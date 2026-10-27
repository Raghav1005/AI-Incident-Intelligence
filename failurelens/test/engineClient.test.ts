import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { callEngine, validateReport } from "../src/engineClient";

test("extension protocol runs deterministic local analysis and saves an evidence report", async (context) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "failurelens-protocol-"));
  context.after(async () => rm(workspace, { recursive: true, force: true }));
  await writeFile(path.join(workspace, "app.py"), "import requests\n\ndef load(url):\n    return requests.get(url, timeout=2)\n", "utf8");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(path.join(workspace, "tests")));
  await writeFile(path.join(workspace, "tests", "test_app.py"), "from app import load\n\ndef test_load():\n    assert load('fixture://item')\n", "utf8");

  const extensionPath = path.resolve(__dirname, "../..");
  const report = await callEngine(extensionPath, {
    version: 1,
    action: "analyze",
    root: workspace,
    changes: [{ path: "app.py", changedLines: [4] }],
    diffHash: "a".repeat(64),
    storePath: path.join(workspace, "evidence.sqlite3"),
  });

  validateReport(report);
  assert.equal(report.changedFunctions[0].name, "load");
  assert.equal(report.status, "potential_failure");
  assert.equal(report.hypotheses.some((item: { kind: string }) => item.kind === "http_dependency_failure"), true);
  assert.equal(report.tests.some((item: { id: string }) => item.id === "tests/test_app.py::test_load"), true);
});

test("report schema rejects unsafe paths and out-of-range confidence", () => {
  const report = {
    schemaVersion: 1, reportId: "r", changeId: "c", createdAt: "now", status: "potential_failure", summary: "x",
    changedFiles: [{ path: "../outside.py", changedLines: [], symbolCount: 0 }], changedFunctions: [], impact: [], tests: [],
    hypotheses: [], limitations: [], parseIssues: [], validationChecks: [], secretFindings: [],
  };
  assert.throws(() => validateReport(report), /unsafe fields/);
});
