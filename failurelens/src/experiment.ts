import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";

export const RUNNER_IMAGE = "failurelens/pytest:py313";
const MAX_OUTPUT_CHARS = 60_000;

export interface ExperimentOutcome {
  status: "confirmed_failure" | "hypothesis_not_supported" | "inconclusive";
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  summary: string;
  output: string;
}

export function buildDockerArgs(workspace: string, testId: string, containerName: string): string[] {
  if (!isSafeTestId(testId)) throw new Error("The selected test identifier is invalid.");
  if (!/^[a-z0-9][a-z0-9-]{0,50}$/.test(containerName)) throw new Error("Invalid experiment container identifier.");
  const source = path.resolve(workspace).replace(/\\/g, "/");
  if (source.includes(",") || source.includes("\n") || source.includes("\r")) throw new Error("Workspace paths with commas or line breaks cannot be mounted safely by this Docker runner.");
  return [
    "run", "--rm", "--pull=never", "--name", containerName,
    "--network=none", "--read-only", "--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=64",
    "--security-opt=no-new-privileges", "--cap-drop=ALL", "--user=10001:10001",
    "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m",
    "--mount", `type=bind,source=${source},target=/workspace,readonly`,
    "--workdir=/workspace", "--env=PYTHONDONTWRITEBYTECODE=1", "--env=PYTEST_DISABLE_PLUGIN_AUTOLOAD=1", "--env=TMPDIR=/tmp",
    RUNNER_IMAGE, "python", "-m", "pytest", "-c", "/dev/null", "-q", "-p", "no:cacheprovider", "--tb=short", testId,
  ];
}

export function isSafeTestId(value: string): boolean {
  if (typeof value !== "string" || value.length > 500 || value.includes("\0") || value.includes("\n") || value.includes("\r")) return false;
  const parts = value.split("::");
  if (parts.length < 2 || parts.length > 3) return false;
  const file = parts[0];
  const nodes = parts.slice(1);
  if (!file.toLowerCase().endsWith(".py") || file.startsWith("/") || /^[A-Za-z]:/.test(file)) return false;
  if (file.replace(/\\/g, "/").split("/").some((part) => part === ".." || part === "")) return false;
  if (!/^[A-Za-z0-9_.\-/ \\]+$/.test(file)) return false;
  return nodes.every((node) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(node));
}

export function redactOutput(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED AWS KEY]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED TOKEN]")
    .replace(/\b(api[_-]?key|password|passwd|secret|token|authorization)\b(["']?\s*[:=]\s*["']?)([^\s"',;}]+)/gi, "$1$2[REDACTED]")
    .slice(0, MAX_OUTPUT_CHARS);
}

export async function runDockerExperiment(workspace: string, testId: string): Promise<ExperimentOutcome> {
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const containerName = `failurelens-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const args = buildDockerArgs(workspace, testId, containerName);
  await inspectImage();
  const execution = await executeDocker(args, containerName);
  const output = redactOutput(`${execution.stdout}${execution.stderr ? `\n${execution.stderr}` : ""}`);
  const classification = classifyTestResult(execution.exitCode, execution.timedOut, output);
  return { ...classification, startedAt, durationMs: Date.now() - start, exitCode: execution.exitCode, output };
}

export function classifyTestResult(exitCode: number | null, timedOut: boolean, output: string): Pick<ExperimentOutcome, "status" | "summary"> {
  if (timedOut) return { status: "inconclusive", summary: "Experiment timed out; the result is inconclusive." };
  const summaryLine = output.split(/\r?\n/).reverse().find((line) => /\b(?:passed|failed|error|errors|skipped|xfailed|xpassed)\b/.test(line)) ?? "";
  if (exitCode === 0 && /\b\d+ passed\b/.test(summaryLine) && !/\b(?:skipped|xfailed|xpassed|failed|errors?)\b/.test(summaryLine)) {
    return { status: "hypothesis_not_supported", summary: "Selected test passed in this isolated run; this does not rule out failures under other conditions." };
  }
  if (exitCode !== null && exitCode !== 0 && /(?:^|\n)FAILED\s+.+\.py::.+/m.test(output)) {
    return { status: "confirmed_failure", summary: "Pytest reported an assertion failure for the selected test. Review the captured evidence before drawing a broader conclusion." };
  }
  return { status: "inconclusive", summary: "Pytest did not produce a classifiable test result." };
}

async function inspectImage(): Promise<void> {
  const result = await runProcess("docker", ["image", "inspect", RUNNER_IMAGE], 10_000);
  if (result.exitCode !== 0) throw new Error("The local FailureLens runner image is unavailable. Build it using the steps in failurelens/engine/DOCKER.md; FailureLens will not pull it automatically.");
}

interface ProcessResult { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; }

export function runProcess(command: string, args: string[], timeoutMs: number): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const append = (current: string, chunk: string): string => (current + chunk).slice(-MAX_OUTPUT_CHARS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout = append(stdout, chunk); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = append(stderr, chunk); });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("Docker is unavailable. Install and start Docker before running a FailureLens experiment."));
    });
    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    });
  });
}

async function executeDocker(args: string[], containerName: string): Promise<ProcessResult> {
  const result = await runProcess("docker", args, 120_000);
  if (result.timedOut) {
    // The name is generated locally from a strict alphanumeric allowlist.
    await runProcess("docker", ["stop", "--time", "1", containerName], 5_000).catch(() => undefined);
  }
  return result;
}
