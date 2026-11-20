// Compares the tests that run at a base ref with those that run in the working
// tree. The base runs in a throwaway worktree; the caller's checkout is only read.
import { spawnSync } from "node:child_process";
import { globSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  compareInventories,
  formatReport,
  unmatchedAddedLines,
  type Entry,
} from "./test-inventory-diff.ts";
import { cleanEnv, git, withBaseWorktree } from "./test-inventory-worktree.ts";

// The globs `npm run test:unit` runs; test-inventory.test.ts checks they match.
export const SUITE_GLOBS = [
  "coordinator/*.test.mjs",
  "scripts/*.test.mjs",
  "scripts/*.test.ts",
];

const REPORTER = join(import.meta.dirname, "test-inventory-reporter.ts");
const TEST_FILE = /\.test\.[cm]?[jt]s$/;

export type InventoryOptions = {
  cwd: string;
  baseRef: string;
  /** Paths or globs, matched at base and at head; empty means the whole suite. */
  patterns: string[];
  pureMove: boolean;
};

export function runTestInventory(options: InventoryOptions): {
  exitCode: number;
  output: string;
} {
  const root = git(options.cwd, ["rev-parse", "--show-toplevel"]).trim();
  const patterns =
    options.patterns.length > 0
      ? options.patterns.map((p) =>
          insideRepo(root, realpathSync(options.cwd), p)
        )
      : SUITE_GLOBS;
  const { files: head, unmatched: headUnmatched } = scope(root, patterns);
  const { base, baseUnmatched, baseEntries, baseSources } = withBaseWorktree(
    root,
    options.baseRef,
    (baseRoot) => {
      const { files, unmatched } = scope(baseRoot, patterns);
      return {
        base: files,
        baseUnmatched: unmatched,
        baseEntries: collect(
          baseRoot,
          files.filter((f) => TEST_FILE.test(f))
        ),
        baseSources: options.pureMove ? read(baseRoot, files) : "",
      };
    }
  );
  // A typo'd path must not pass as "no difference"; the suite globs may match nothing.
  if (options.patterns.length > 0) {
    const missing = headUnmatched.filter((p) => baseUnmatched.includes(p));
    if (missing.length > 0) {
      throw new Error(`${missing.join(", ")} matches no file at base or head`);
    }
  }
  const headEntries = collect(
    root,
    head.filter((f) => TEST_FILE.test(f))
  );
  if (baseEntries.length === 0 && headEntries.length === 0) {
    throw new Error("no tests in scope at base or head");
  }
  const report = formatReport({
    baseLabel: options.baseRef,
    base: baseEntries,
    head: headEntries,
  });
  let output = `${report.text}scoped files: ${base.length} at base, ${head.length} at head\n`;
  const differences = compareInventories(baseEntries, headEntries);
  const reasons: string[] = [];
  const missing = differences.missing.reduce(
    (sum, entry) => sum + entry.count,
    0
  );
  const added = differences.added.reduce((sum, entry) => sum + entry.count, 0);
  if (missing > 0) reasons.push(`${missing} tests missing at head`);
  if (added > 0) reasons.push(`${added} added at head`);
  let ok = report.equal;
  if (options.pureMove) {
    const unmatched = unmatchedAddedLines(baseSources, read(root, head));
    ok &&= unmatched.length === 0;
    if (unmatched.length > 0) {
      reasons.push(
        `pure move: ${unmatched.length} unmatched line${unmatched.length === 1 ? "" : "s"}`
      );
    }
    output +=
      unmatched.length === 0
        ? "pure move: every added line matches a removed line\n"
        : `pure move: ${unmatched.length} added lines match no removed line:\n${unmatched.map((l) => `  + ${l}`).join("\n")}\n`;
  }
  output += ok
    ? "RESULT: PASS\n"
    : `RESULT: FAIL (exit 1): ${reasons.join(", ")}\n`;
  return { exitCode: ok ? 0 : 1, output };
}

// Patterns are relative to the caller's directory but matched from each root.
function insideRepo(root: string, cwd: string, pattern: string): string {
  const path = relative(root, resolve(cwd, pattern));
  if (path.startsWith("..") || isAbsolute(path)) {
    throw new Error(`${pattern} is outside the repository`);
  }
  return path;
}

function scope(
  root: string,
  patterns: string[]
): { files: string[]; unmatched: string[] } {
  const matches = patterns.map((pattern) =>
    globSync(pattern, { cwd: root, exclude: (name) => name === "node_modules" })
  );
  return {
    files: [...new Set(matches.flat())].sort(),
    unmatched: patterns.filter((_, i) => matches[i]?.length === 0),
  };
}

function read(root: string, files: string[]): string {
  return files.map((file) => readFileSync(join(root, file), "utf8")).join("\n");
}

function collect(root: string, files: string[]): Entry[] {
  if (files.length === 0) return [];
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${REPORTER}`,
      "--test-reporter-destination=stdout",
      ...files.map((f) => (isAbsolute(f) ? f : `./${f}`)),
    ],
    {
      cwd: root,
      env: cleanEnv(),
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    }
  );
  if (result.error) throw result.error;
  const entries = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Entry);
  // A failing test exits 1 but still reports; no report at all means the run broke.
  if (entries.length === 0 && result.status !== 0) {
    throw new Error(
      `test run in ${root} produced no inventory:\n${result.stderr}`
    );
  }
  return entries;
}
