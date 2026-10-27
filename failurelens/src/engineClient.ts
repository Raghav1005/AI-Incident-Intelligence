import { spawn } from "node:child_process";
import * as path from "node:path";
import type { ChangedFile } from "./analysis";

export interface EvidenceLocation { path: string; line: number; symbol?: string; }
export interface Hypothesis {
  id: string; kind: string; title: string; description: string; supportingEvidence: EvidenceLocation[];
  potentialImpact: string; proposedExperiment: string; expectedOutcome: string; confidence: number;
  limitations: string; validationStatus: string; candidateTests: string[];
}
export interface InvestigationReport {
  schemaVersion: number; reportId: string; changeId: string; createdAt: string; status: string; summary: string;
  changedFiles: Array<{ path: string; changedLines: number[]; symbolCount: number }>;
  changedFunctions: Array<{ path: string; name: string; lineno: number; endLine: number }>;
  impact: Array<{ path: string; symbol: string; lineno: number; distance: number; relationship: string; confidence: number }>;
  tests: Array<{ id: string; path: string; name: string; lineno: number; relevance: string; confidence: number }>;
  hypotheses: Hypothesis[]; limitations: string[]; parseIssues: Array<{ path: string; reason: string }>;
  validationChecks: Array<{ name: string; status: string; detail: string }>;
  secretFindings: Array<{ path: string; line: number; kind: string }>;
  experiments?: Array<{ status: string; startedAt: string; durationMs: number; exitCode: number | null; summary: string; output: string }>;
}

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export async function callEngine(extensionPath: string, request: Record<string, unknown>): Promise<any> {
  const serialized = JSON.stringify(request);
  if (Buffer.byteLength(serialized, "utf8") > MAX_REQUEST_BYTES) throw new Error("FailureLens request is too large.");
  const script = path.join(extensionPath, "engine", "failurelens_engine.py");
  const child = spawn("python", [script], {
    cwd: extensionPath,
    shell: false,
    windowsHide: true,
    env: minimalPythonEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("FailureLens Python analysis timed out after 30 seconds."));
    }, 30_000);
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > MAX_RESPONSE_BYTES) {
        child.kill();
        finish(new Error("FailureLens analysis response exceeded the size limit."));
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on("error", () => finish(new Error("Could not start Python. Configure Python 3.10+ on PATH to use FailureLens.")));
    child.on("close", (code) => {
      if (settled) return;
      let parsed: any;
      try { parsed = JSON.parse(stdout); }
      catch { finish(new Error(code === 0 ? "FailureLens returned an invalid analysis response." : "FailureLens analysis failed to start or complete.")); return; }
      if (code !== 0 || parsed?.error) {
        finish(new Error(typeof parsed?.error === "string" ? parsed.error : "FailureLens analysis failed."));
        return;
      }
      finish(undefined, parsed);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(serialized);
  });
}

export function toEngineChanges(changes: ChangedFile[]): Array<{ path: string; changedLines: number[] }> {
  return changes.map(({ path, changedLines }) => ({ path, changedLines }));
}

function minimalPythonEnvironment(): NodeJS.ProcessEnv {
  const allowed = ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE"];
  const result: NodeJS.ProcessEnv = { PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" };
  for (const key of allowed) {
    const value = process.env[key];
    if (value) result[key] = value;
  }
  return result;
}

export function validateReport(value: any): asserts value is InvestigationReport {
  if (!value || value.schemaVersion !== 1 || typeof value.reportId !== "string" || !Array.isArray(value.hypotheses)
      || !Array.isArray(value.changedFiles) || !Array.isArray(value.tests) || !Array.isArray(value.impact)
      || !Array.isArray(value.changedFunctions) || !Array.isArray(value.validationChecks) || !Array.isArray(value.secretFindings)
      || !Array.isArray(value.parseIssues) || !Array.isArray(value.limitations)) {
    throw new Error("FailureLens returned a report that did not match the supported schema.");
  }
  const safePath = (item: any) => typeof item === "string" && item.length > 0 && !/[\u0000-\u001f\u007f]/.test(item)
    && !item.startsWith("/") && !/^[A-Za-z]:/.test(item) && !item.replace(/\\/g, "/").split("/").some((part) => part === ".." || part === "." || part === "");
  if (value.changedFiles.some((item: any) => !safePath(item?.path) || !Array.isArray(item.changedLines) || item.changedLines.some((line: any) => !Number.isInteger(line) || line < 1))
      || value.changedFunctions.some((item: any) => !safePath(item?.path) || !Number.isInteger(item.lineno) || item.lineno < 1)
      || value.impact.some((item: any) => !safePath(item?.path) || !Number.isInteger(item.lineno) || item.lineno < 1)
      || value.tests.some((item: any) => !safePath(item?.path) || typeof item.id !== "string" || typeof item.name !== "string")
      || value.hypotheses.some((item: any) => typeof item.id !== "string" || typeof item.title !== "string" || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1)
      || value.hypotheses.some((item: any) => !Array.isArray(item.supportingEvidence) || item.supportingEvidence.some((evidence: any) => !safePath(evidence?.path) || !Number.isInteger(evidence.line) || evidence.line < 1))
      || value.validationChecks.some((item: any) => typeof item.name !== "string" || typeof item.status !== "string")
      || value.secretFindings.some((item: any) => !safePath(item?.path) || !Number.isInteger(item.line) || item.line < 1)) {
    throw new Error("FailureLens report contained invalid or unsafe fields.");
  }
}

export function reportToText(report: InvestigationReport): string {
  const lines = [
    `FailureLens investigation · ${report.reportId}`,
    `Change ${report.changeId} · ${report.status.replace(/_/g, " ")} · ${report.createdAt}`,
    report.summary,
    "A confirmed failure status means the selected pytest node failed in this run; it does not prove this diff introduced the failure.",
    "",
    "CHANGED FUNCTIONS",
    ...(report.changedFunctions.length ? report.changedFunctions.map((item) => `  ${item.path}:${item.lineno}  ${item.name}`) : ["  No changed function matched the changed lines."]),
    "",
    `POTENTIAL FAILURE HYPOTHESES (${report.hypotheses.length})`,
  ];
  for (const hypothesis of report.hypotheses) {
    lines.push(`  ${hypothesis.title} · ${hypothesis.validationStatus} · confidence ${Math.round(hypothesis.confidence * 100)}%`);
    lines.push(`    ${hypothesis.description}`);
    for (const evidence of hypothesis.supportingEvidence) lines.push(`    Evidence: ${evidence.path}:${evidence.line}${evidence.symbol ? ` (${evidence.symbol})` : ""}`);
    lines.push(`    Try: ${hypothesis.proposedExperiment}`);
    lines.push(`    Expected: ${hypothesis.expectedOutcome}`);
    lines.push(`    Limitation: ${hypothesis.limitations}`);
  }
  lines.push("", `POTENTIALLY AFFECTED CALLERS (${report.impact.length})`);
  for (const item of report.impact) lines.push(`  ${item.path}:${item.lineno}  ${item.symbol} · ${item.relationship} · ${Math.round(item.confidence * 100)}%`);
  lines.push("", `DISCOVERED TESTS (${report.tests.length})`);
  for (const item of report.tests) lines.push(`  ${item.id} · ${item.relevance} · ${Math.round(item.confidence * 100)}%`);
  lines.push("", "INDEPENDENT VALIDATION CHECKS");
  for (const check of report.validationChecks ?? []) lines.push(`  ${check.name}: ${check.status} · ${check.detail}`);
  for (const finding of report.secretFindings ?? []) lines.push(`  Key-like pattern requires review: ${finding.kind} at ${finding.path}:${finding.line}; the matched value was omitted.`);
  if (report.experiments?.length) {
    lines.push("", "EXPERIMENT RESULTS");
    for (const experiment of report.experiments) lines.push(`  ${experiment.status.toUpperCase()} · ${experiment.summary}\n${experiment.output}`);
  }
  if (report.parseIssues.length) {
    lines.push("", "FILES NOT FULLY ANALYZED");
    for (const issue of report.parseIssues) lines.push(`  ${issue.path} · ${issue.reason}`);
  }
  lines.push("", "LIMITATIONS");
  for (const limitation of report.limitations) lines.push(`  ${limitation}`);
  lines.push("", "A passing experiment only describes the tested conditions; it does not establish that all failures were eliminated.");
  return lines.join("\n");
}

