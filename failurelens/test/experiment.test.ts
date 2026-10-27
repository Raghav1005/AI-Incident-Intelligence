import assert from "node:assert/strict";
import test from "node:test";
import { buildDockerArgs, classifyTestResult, isSafeTestId, redactOutput, RUNNER_IMAGE, runProcess } from "../src/experiment";

test("runner is restricted and executes one validated pytest node without a shell", () => {
  const args = buildDockerArgs("D:\\work\\sample", "tests/test_api.py::test_timeout", "failurelens-test-123");
  assert.equal(args[0], "run");
  assert.equal(args.includes("--network=none"), true);
  assert.equal(args.includes("--read-only"), true);
  assert.equal(args.includes("--cap-drop=ALL"), true);
  assert.equal(args.includes("--memory=512m"), true);
  assert.equal(args.includes("/dev/null"), true);
  assert.equal(args.includes(RUNNER_IMAGE), true);
  assert.equal(args.at(-1), "tests/test_api.py::test_timeout");
  assert.equal(isSafeTestId("tests/test_api.py::TestClient::test_timeout"), true);
  assert.equal(isSafeTestId("../../outside.py::test_code"), false);
  assert.equal(isSafeTestId("tests/test_api.py::test;Invoke-Expression"), false);
  assert.throws(() => buildDockerArgs("D:\\work\\sample", "tests/test_api.py;evil::test", "failurelens-test-123"));
});

test("experiment output redacts common credentials and private keys", () => {
  const output = redactOutput("password=hunter2 token: abcdef AKIA1234567890ABCDEF -----BEGIN RSA PRIVATE KEY-----hidden-----END RSA PRIVATE KEY-----");
  assert.equal(output.includes("hunter2"), false);
  assert.equal(output.includes("abcdef"), false);
  assert.equal(output.includes("AKIA1234567890ABCDEF"), false);
  assert.equal(output.includes("hidden"), false);
  assert.equal(output.includes("[REDACTED"), true);
});

test("pytest outcomes distinguish assertion failures from passing and inconclusive runs", () => {
  assert.equal(classifyTestResult(1, false, "FAILED tests/test_api.py::test_timeout").status, "confirmed_failure");
  assert.equal(classifyTestResult(0, false, "1 passed").status, "hypothesis_not_supported");
  assert.equal(classifyTestResult(1, false, "ModuleNotFoundError").status, "inconclusive");
  assert.equal(classifyTestResult(0, false, "1 skipped").status, "inconclusive");
  assert.equal(classifyTestResult(null, true, "").status, "inconclusive");
});

test("runner timeout stops a bounded child process", async () => {
  const result = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], 50);
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
});
