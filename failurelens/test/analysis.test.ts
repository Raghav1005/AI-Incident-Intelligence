import assert from "node:assert/strict";
import test from "node:test";
import { isPythonPath, safeDiffPath, summarizeDiff } from "../src/analysis";

test("summarizes modified files and ignores diff metadata", () => {
  const result = summarizeDiff([
    "diff --git a/service.py b/service.py",
    "--- a/service.py",
    "+++ b/service.py",
    "@@ -1,2 +1,3 @@",
    " unchanged()",
    "-    return old_value",
    "+    return new_value",
    "+    raise TimeoutError()",
    "\\ No newline at end of file",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n"));

  assert.deepEqual(result.files, [
    { path: "README.md", addedLines: 1, removedLines: 1, changedLines: [1, 1] },
    { path: "service.py", addedLines: 2, removedLines: 1, changedLines: [2, 2, 3] },
  ]);
  assert.equal(result.totalAddedLines, 3);
  assert.equal(result.totalRemovedLines, 2);
});

test("rejects absolute and parent-traversal diff paths", () => {
  assert.equal(safeDiffPath("b/../../outside.py"), undefined);
  assert.equal(safeDiffPath("b/C:/outside.py"), undefined);
  assert.equal(safeDiffPath("b//outside.py"), undefined);
  assert.equal(safeDiffPath("b/hidden\nname.py"), undefined);
  assert.equal(safeDiffPath("/dev/null"), undefined);
  assert.equal(safeDiffPath("b/src/worker.py"), "src/worker.py");
});

test("recognizes Python paths case-insensitively", () => {
  assert.equal(isPythonPath("src/worker.PY"), true);
  assert.equal(isPythonPath("src/worker.ts"), false);
});
