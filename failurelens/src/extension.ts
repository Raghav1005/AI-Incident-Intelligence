import * as vscode from "vscode";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { collectGitPatch, isPythonPath, summarizeDiff, type ChangedFile } from "./analysis";
import { callEngine, reportToText, toEngineChanges, validateReport, type InvestigationReport } from "./engineClient";
import { runDockerExperiment } from "./experiment";

interface GitChange { uri: vscode.Uri; status: number; }
interface GitRepository {
  rootUri: vscode.Uri;
  state: { indexChanges: GitChange[]; workingTreeChanges: GitChange[]; untrackedChanges: GitChange[] };
  diffWith(ref: string): Promise<GitChange[]>;
  diffWith(ref: string, path: string): Promise<string>;
}
interface GitExtension { getAPI(version: 1): { repositories: GitRepository[] }; }

interface ReportNode {
  label: string;
  description?: string;
  tooltip?: string;
  path?: string;
  line?: number;
  children?: ReportNode[];
}

class FindingsProvider implements vscode.TreeDataProvider<ReportNode> {
  private readonly emitter = new vscode.EventEmitter<ReportNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private nodes: ReportNode[] = [{ label: "Run Analyze Changes to build an investigation report." }];

  setReport(report: InvestigationReport): void {
    const functions = report.changedFunctions.map((fn) => ({
      label: `${fn.name}()`, description: `${fn.path}:${fn.lineno}`, path: fn.path, line: fn.lineno,
    }));
    const changedFiles = report.changedFiles.map((file) => ({
      label: file.path, description: `${file.symbolCount} changed function(s) · ${file.changedLines.length} changed line reference(s)`,
    }));
    const hypotheses = report.hypotheses.map((hypothesis) => ({
      label: `${hypothesis.title} · ${hypothesis.validationStatus.replace(/_/g, " ")}`,
      description: `${Math.round(hypothesis.confidence * 100)}% · ${hypothesis.kind}`,
      tooltip: `${hypothesis.description}\n\n${hypothesis.limitations}`,
      children: [
        ...hypothesis.supportingEvidence.map((evidence) => ({ label: `Evidence: ${evidence.symbol ?? evidence.path}`, description: `${evidence.path}:${evidence.line}`, path: evidence.path, line: evidence.line })),
        { label: `Potential impact: ${hypothesis.potentialImpact}` },
        { label: `Proposed experiment: ${hypothesis.proposedExperiment}` },
        { label: `Expected: ${hypothesis.expectedOutcome}` },
        { label: `Limitations: ${hypothesis.limitations}` },
      ],
    }));
    const impacts = report.impact.map((item) => ({
      label: `${item.symbol}()`, description: `${item.path}:${item.lineno} · inferred · ${Math.round(item.confidence * 100)}%`,
      tooltip: item.relationship, path: item.path, line: item.lineno,
    }));
    const tests = report.tests.map((item) => ({
      label: item.id, description: `${item.relevance} relationship · ${Math.round(item.confidence * 100)}%`,
      path: item.path, line: item.lineno,
    }));
    this.nodes = [
      { label: report.summary, description: `${report.status.replace(/_/g, " ")} · ${report.reportId}` },
      { label: `Changed Python files (${report.changedFiles.length})`, children: changedFiles.length ? changedFiles : [{ label: "No changed Python files" }] },
      { label: `Changed functions (${functions.length})`, children: functions.length ? functions : [{ label: "No function matched the changed lines" }] },
      { label: `Potential failure hypotheses (${hypotheses.length})`, children: hypotheses.length ? hypotheses : [{ label: "No rule-based review prompt matched this change" }] },
      { label: `Potentially affected callers (${impacts.length})`, children: impacts.length ? impacts : [{ label: "No local caller relationship inferred" }] },
      { label: `Discovered tests (${tests.length})`, children: tests.length ? tests : [{ label: "No pytest-style test functions found" }] },
      { label: "Independent validation checks", children: [
        ...(report.validationChecks ?? []).map((item) => ({ label: `${item.name}: ${item.status}`, description: item.detail })),
        ...(report.secretFindings ?? []).map((item) => ({ label: `Review key-like pattern: ${item.kind}`, description: `${item.path}:${item.line}` })),
      ] },
      { label: `Limitations (${report.limitations.length + report.parseIssues.length})`, children: [
        ...report.limitations.map((label) => ({ label })),
        ...report.parseIssues.map((item) => ({ label: `${item.path}: ${item.reason}` })),
      ] },
      ...(report.experiments?.length ? [{ label: `Experiment history (${report.experiments.length})`, children: report.experiments.map((item) => ({ label: `${item.status} · ${item.summary}`, tooltip: item.output })) }] : []),
    ];
    this.emitter.fire();
  }

  getTreeItem(node: ReportNode): vscode.TreeItem {
    const item = new vscode.TreeItem(node.label, node.children?.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.description = node.description;
    item.tooltip = node.tooltip;
    if (node.path) {
      item.command = { command: "failurelens.openSourceLocation", title: "Open Source Location", arguments: [node.path, node.line] };
    }
    return item;
  }

  getChildren(node?: ReportNode): ReportNode[] { return node?.children ?? this.nodes; }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("FailureLens");
  const findings = new FindingsProvider();
  const diagnostics = vscode.languages.createDiagnosticCollection("FailureLens");
  let activeRepository: GitRepository | undefined;
  let currentReport: InvestigationReport | undefined;
  context.subscriptions.push(output, diagnostics, vscode.window.registerTreeDataProvider("failurelens.findings", findings));

  let storePath: string | undefined;
  const displayReport = async (report: InvestigationReport) => {
    currentReport = report;
    findings.setReport(report);
    output.clear();
    output.appendLine(reportToText(report));
    await publishDiagnostics(report, activeRepository?.rootUri, diagnostics);
  };

  context.subscriptions.push(vscode.commands.registerCommand("failurelens.analyzeChanges", async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("Trust this workspace before FailureLens analyzes Python files.");
      return;
    }
    try {
      const repository = await findRepository();
      if (!repository) {
        void vscode.window.showInformationMessage("FailureLens did not find an open Git repository.");
        return;
      }
      activeRepository = repository;
      storePath = reportDatabasePath(context, repository.rootUri);
      const { diff, files } = await collectChangedPythonFiles(repository);
      if (files.length === 0) {
        void vscode.window.showInformationMessage("FailureLens found no changed Python files in the current Git diff.");
      }
      const raw = await callEngine(context.extensionPath, {
        version: 1, action: "analyze", root: repository.rootUri.fsPath, changes: toEngineChanges(files),
        diffHash: createHash("sha256").update(diff).digest("hex"), storePath,
      });
      validateReport(raw);
      await displayReport(raw);
      await showReport(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Python analysis failed.";
      output.appendLine(`FailureLens could not complete the analysis: ${message}`);
      void vscode.window.showErrorMessage(`FailureLens analysis failed: ${message}`);
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand("failurelens.openSourceLocation", async (relativePath: string, line?: number) => {
    if (!activeRepository || typeof relativePath !== "string") return;
    const normalized = relativePath.replace(/\\/g, "/");
    if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").some((part) => !part || part === "..")) return;
    const target = vscode.Uri.joinPath(activeRepository.rootUri, ...normalized.split("/"));
    try {
      const [realRoot, realTarget] = await Promise.all([realpath(activeRepository.rootUri.fsPath), realpath(target.fsPath)]);
      const relative = path.relative(realRoot, realTarget);
      if (relative.startsWith("..") || path.isAbsolute(relative)) return;
      const document = await vscode.workspace.openTextDocument(target);
      const editor = await vscode.window.showTextDocument(document, { preview: true });
      if (typeof line === "number" && line > 0) {
        const position = new vscode.Position(Math.min(line - 1, document.lineCount - 1), 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } catch {
      void vscode.window.showInformationMessage("That source location is no longer available inside the repository.");
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand("failurelens.runExperiment", async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("Trust this workspace before running a FailureLens experiment.");
      return;
    }
    if (!activeRepository || !currentReport) {
      void vscode.window.showInformationMessage("Analyze changes first to create an experiment plan.");
      return;
    }
    let repository: GitRepository | undefined;
    try { repository = await findRepository(); }
    catch { void vscode.window.showWarningMessage("FailureLens could not connect to the built-in Git extension."); return; }
    if (!repository) {
      void vscode.window.showInformationMessage("Open a Git workspace before running a FailureLens experiment.");
      return;
    }
    activeRepository = repository;
    storePath = reportDatabasePath(context, repository.rootUri);
    let latest: any;
    try {
      latest = await callEngine(context.extensionPath, { version: 1, action: "latest", storePath });
      if (latest?.report) validateReport(latest.report);
    } catch (error) {
      const message = error instanceof Error ? error.message : "FailureLens could not load the current report.";
      void vscode.window.showWarningMessage(message);
      return;
    }
    if (!latest?.report || latest.report.reportId !== currentReport.reportId) {
      currentReport = undefined;
      void vscode.window.showInformationMessage("This workspace has no current plan. Analyze its changes before running an experiment.");
      return;
    }
    const previousChangeId = latest.report.changeId;
    let report: InvestigationReport;
    try {
      const snapshot = await collectChangedPythonFiles(repository);
      const fresh = await callEngine(context.extensionPath, {
        version: 1, action: "analyze", root: repository.rootUri.fsPath, changes: toEngineChanges(snapshot.files),
        diffHash: createHash("sha256").update(snapshot.diff).digest("hex"), storePath,
      });
      validateReport(fresh);
      if (fresh.changeId !== previousChangeId) {
        await displayReport(fresh);
        currentReport = fresh;
        void vscode.window.showInformationMessage("The code changed since this report. FailureLens refreshed the analysis; review it and run the experiment again.");
        return;
      }
      report = fresh;
      await displayReport(fresh);
    } catch (error) {
      const message = error instanceof Error ? error.message : "FailureLens could not verify the current code change.";
      void vscode.window.showWarningMessage(message);
      return;
    }
    currentReport = report;
    if (!report.hypotheses.length) {
      void vscode.window.showInformationMessage("No failure hypothesis or test target is available for an experiment.");
      return;
    }
    const selectedHypothesis = await vscode.window.showQuickPick(report.hypotheses.map((item) => ({
      label: item.title, description: `${item.validationStatus.replace(/_/g, " ")} · ${item.kind}`, detail: item.proposedExperiment, id: item.id,
    })), { placeHolder: "Choose a potential failure to investigate" });
    if (!selectedHypothesis) return;
    const allowedTests = selectedHypothesis.id
      ? new Set(report.hypotheses.find((item) => item.id === selectedHypothesis.id)?.candidateTests ?? []) : new Set<string>();
    const cases = report.tests.filter((item) => allowedTests.size === 0 || allowedTests.has(item.id));
    if (!cases.length) {
      void vscode.window.showInformationMessage("No candidate pytest test was discovered. FailureLens will not invent a command or run arbitrary project instructions.");
      return;
    }
    const selectedTest = await vscode.window.showQuickPick(cases.map((item) => ({
      label: item.id, description: `${item.relevance} relationship · ${Math.round(item.confidence * 100)}%`, testId: item.id,
    })), { placeHolder: "Choose one discovered pytest test" });
    if (!selectedTest) return;

    const approval = await vscode.window.showWarningMessage(
      `Run ${selectedTest.testId} for “${selectedHypothesis.label}” in Docker? The container has no network, mounts the workspace read-only, and has resource limits. Test code still executes and may read workspace files.`,
      { modal: true }, "Run approved experiment",
    );
    if (approval !== "Run approved experiment") return;

    try {
      if (!storePath) throw new Error("The evidence store is not available for this workspace.");
      const lastSnapshot = await collectChangedPythonFiles(repository);
      const verified = await callEngine(context.extensionPath, {
        version: 1, action: "analyze", root: repository.rootUri.fsPath, changes: toEngineChanges(lastSnapshot.files),
        diffHash: createHash("sha256").update(lastSnapshot.diff).digest("hex"), storePath,
      });
      validateReport(verified);
      if (verified.changeId !== report.changeId) {
        await displayReport(verified);
        void vscode.window.showInformationMessage("The code changed while the experiment was awaiting approval. FailureLens refreshed the report; review it and start again.");
        return;
      }
      report = verified;
      currentReport = verified;
      if (!report.hypotheses.some((item) => item.id === selectedHypothesis.id)
          || !report.tests.some((item) => item.id === selectedTest.testId)) {
        await displayReport(verified);
        void vscode.window.showInformationMessage("The selected hypothesis or test is no longer in the current report. Review the updated plan and try again.");
        return;
      }
      let result = await runDockerExperiment(activeRepository.rootUri.fsPath, selectedTest.testId);
      const afterSnapshot = await collectChangedPythonFiles(repository);
      const afterRun = await callEngine(context.extensionPath, {
        version: 1, action: "analyze", root: repository.rootUri.fsPath, changes: toEngineChanges(afterSnapshot.files),
        diffHash: createHash("sha256").update(afterSnapshot.diff).digest("hex"),
      });
      validateReport(afterRun);
      if (afterRun.changeId !== report.changeId) {
        result = { ...result, status: "inconclusive", summary: "Workspace code changed during the experiment; captured test output cannot validate the analyzed change." };
      }
      const raw = await callEngine(context.extensionPath, {
        version: 1, action: "recordExperiment", storePath, reportId: report.reportId,
        experiment: { ...result, hypothesisId: selectedHypothesis.id, testId: selectedTest.testId },
      });
      validateReport(raw);
      await displayReport(raw);
      await showReport(raw);
      void vscode.window.showInformationMessage(`FailureLens recorded the experiment as ${result.status.replace(/_/g, " ")}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Experiment could not be completed.";
      output.appendLine(`Experiment not run or not recorded: ${message}`);
      void vscode.window.showWarningMessage(message);
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand("failurelens.reviewResults", async () => {
    try {
      activeRepository = await findRepository();
      if (!activeRepository) {
        void vscode.window.showInformationMessage("Open a Git workspace before reviewing its FailureLens report.");
        return;
      }
      storePath = reportDatabasePath(context, activeRepository.rootUri);
      const raw = await callEngine(context.extensionPath, { version: 1, action: "latest", storePath });
      if (!raw?.report) {
        void vscode.window.showInformationMessage("FailureLens has no saved investigation report yet. Analyze changes first.");
        return;
      }
      validateReport(raw.report);
      await displayReport(raw.report);
      await showReport(raw.report);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The saved report could not be opened.";
      void vscode.window.showErrorMessage(message);
    }
  }));
}

async function findRepository(): Promise<GitRepository | undefined> {
  const git = vscode.extensions.getExtension<GitExtension>("vscode.git");
  if (!git) return undefined;
  const api = await git.activate();
  return api.getAPI(1).repositories[0];
}

async function collectChangedPythonFiles(repository: GitRepository): Promise<{ diff: string; files: ChangedFile[] }> {
  const includeUntracked = vscode.workspace.getConfiguration("failurelens").get<boolean>("includeUntrackedPythonFiles", false);
  const trackedItems = [
    ...repository.state.indexChanges,
    ...repository.state.workingTreeChanges,
  ];
  const relativeToRepository = (uri: vscode.Uri): string => path.relative(repository.rootUri.fsPath, uri.fsPath).replace(/\\/g, "/");
  const trackedPythonPaths = [...new Set(trackedItems.map((change) => relativeToRepository(change.uri)).filter(isPythonPath))];
  const diff = await collectGitPatch(repository, trackedPythonPaths);
  if (Buffer.byteLength(diff, "utf8") > 10 * 1024 * 1024) {
    throw new Error("The Git diff exceeds the 10 MB analysis limit. Narrow the staged or working changes and try again.");
  }
  const summary = summarizeDiff(diff);
  const knownPaths = new Set(trackedPythonPaths);
  const modified = summary.files.filter((file) => isPythonPath(file.path) && knownPaths.has(file.path));
  const untracked: ChangedFile[] = includeUntracked
    ? repository.state.untrackedChanges.filter((item) => item.uri.fsPath.toLowerCase().endsWith(".py"))
      .map((item) => ({ path: relativeToRepository(item.uri), addedLines: 0, removedLines: 0, changedLines: [] }))
    : [];
  return { diff, files: [...new Map([...modified, ...untracked].map((file) => [file.path, file])).values()] };
}

function reportDatabasePath(context: vscode.ExtensionContext, root: vscode.Uri): string {
  const workspaceKey = process.platform === "win32" ? root.fsPath.toLowerCase() : root.fsPath;
  const digest = createHash("sha256").update(path.resolve(workspaceKey)).digest("hex").slice(0, 24);
  return path.join(context.globalStorageUri.fsPath, `evidence-${digest}.sqlite3`);
}

async function showReport(report: InvestigationReport): Promise<void> {
  const document = await vscode.workspace.openTextDocument({ language: "plaintext", content: reportToText(report) });
  await vscode.window.showTextDocument(document, { preview: true });
}

async function publishDiagnostics(report: InvestigationReport, root: vscode.Uri | undefined, collection: vscode.DiagnosticCollection): Promise<void> {
  collection.clear();
  if (!root) return;
  const grouped = new Map<string, vscode.Diagnostic[]>();
  for (const hypothesis of report.hypotheses) {
    for (const evidence of hypothesis.supportingEvidence.slice(0, 1)) {
      const uri = vscode.Uri.joinPath(root, ...evidence.path.replace(/\\/g, "/").split("/"));
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(Math.max(evidence.line - 1, 0), 0, Math.max(evidence.line - 1, 0), 1),
        `FailureLens review prompt: ${hypothesis.title}. This is not a confirmed defect.`,
        vscode.DiagnosticSeverity.Information,
      );
      diagnostic.source = "FailureLens";
      diagnostic.code = hypothesis.kind;
      grouped.set(uri.toString(), [...(grouped.get(uri.toString()) ?? []), diagnostic]);
    }
  }
  for (const [uri, items] of grouped) collection.set(vscode.Uri.parse(uri), items);
}

export function deactivate(): void {}
