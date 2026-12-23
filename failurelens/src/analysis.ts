export interface ChangedFile {
  path: string;
  addedLines: number;
  removedLines: number;
  changedLines: number[];
}

export interface DiffSummary {
  files: ChangedFile[];
  totalAddedLines: number;
  totalRemovedLines: number;
}

/** Collect path-specific string patches; Git's no-path overload returns Change[] instead. */
export async function collectDiffForPaths(paths: string[], readDiff: (path: string) => Promise<string>): Promise<string> {
  const uniquePaths = [...new Set(paths)];
  const patches: string[] = [];
  for (let start = 0; start < uniquePaths.length; start += 8) {
    const batch = uniquePaths.slice(start, start + 8);
    const results: unknown[] = await Promise.all(batch.map((path) => readDiff(path)));
    results.forEach((result, index) => {
      if (typeof result !== "string") {
        throw new TypeError(`Git returned a non-string diff for '${batch[index]}'. FailureLens expected a path-specific patch.`);
      }
      if (result) patches.push(result);
    });
  }
  return patches.join("\n");
}

export interface GitPatchRepository {
  diffWith(ref: string, path: string): Promise<string>;
}

export function collectGitPatch(repository: GitPatchRepository, paths: string[]): Promise<string> {
  return collectDiffForPaths(paths, (path) => repository.diffWith("HEAD", path));
}

/** Parse the file and line counts from a unified Git diff without executing it. */
export function summarizeDiff(diff: string): DiffSummary {
  const byPath = new Map<string, ChangedFile>();
  let current: ChangedFile | undefined;
  let currentLine = 0;

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      current = undefined;
      currentLine = 0;
      continue;
    }

    if (line.startsWith("+++ ")) {
      const path = safeDiffPath(line.slice(4));
      if (!path) {
        current = undefined;
        continue;
      }
      current = byPath.get(path) ?? { path, addedLines: 0, removedLines: 0, changedLines: [] };
      byPath.set(path, current);
      continue;
    }

    if (current && line.startsWith("@@ ")) {
      const match = line.match(/\+(\d+)(?:,\d+)?\s+@@/);
      if (match) currentLine = Number(match[1]);
      continue;
    }

    if (!current || line.startsWith("+++") || line.startsWith("---") || line.startsWith("\\")) {
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.addedLines += 1;
      current.changedLines.push(currentLine++);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.removedLines += 1;
      if (currentLine > 0) current.changedLines.push(currentLine);
    } else if (line.startsWith(" ")) {
      currentLine += 1;
    }
  }

  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    totalAddedLines: files.reduce((sum, file) => sum + file.addedLines, 0),
    totalRemovedLines: files.reduce((sum, file) => sum + file.removedLines, 0),
  };
}

/** Accept only repository-relative paths from Git output. */
export function safeDiffPath(headerPath: string): string | undefined {
  const unquoted = headerPath.startsWith('"') && headerPath.endsWith('"')
    ? headerPath.slice(1, -1).replace(/\\([\\"abfnrtv])/g, (_match, escaped: string) => {
      const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", '"': '"' };
      return escapes[escaped] ?? escaped;
    })
    : headerPath;

  if (unquoted === "/dev/null") return undefined;
  const withoutPrefix = unquoted.startsWith("b/") ? unquoted.slice(2) : unquoted;
  if (!withoutPrefix || /[\u0000-\u001f\u007f]/.test(withoutPrefix) || withoutPrefix.startsWith("/") || /^[A-Za-z]:/.test(withoutPrefix)) return undefined;
  const segments = withoutPrefix.replace(/\\/g, "/").split("/");
  if (segments.some((part) => part === ".." || part === "")) return undefined;
  return segments.join("/");
}

export function isPythonPath(path: string): boolean {
  return path.toLowerCase().endsWith(".py");
}
