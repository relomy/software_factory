// Compares the tests that run at a base ref with those that run in the working
// tree. The base runs in a throwaway worktree; the caller's checkout is only read.
import { spawnSync } from "node:child_process";
import { globSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { formatReport, type Entry } from "./test-inventory-diff.ts";
import {
  proveMoves,
  type MoveProof,
  type PairSpec,
} from "./test-inventory-pairs.ts";
import { memberReferences } from "./test-inventory-references.ts";
import { detectRenames } from "./test-inventory-renames.ts";
import { proveScopedMove, type SourceFile } from "./test-inventory-scoped.ts";
import { cleanEnv, git, withBaseWorktree } from "./test-inventory-worktree.ts";

// The globs behind `npm run test:unit` and `npm run test:mutation-tool` together
// (scripts/unit-test-files.ts); test-inventory.test.ts checks they match.
export const SUITE_GLOBS = [
  "coordinator/*.test.mjs",
  "coordinator/*.test.ts",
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
  /** `--pure-move`: without pairs, compares the scoped files as one pair. */
  pureMove: boolean;
  /** Explicit pairs for the ordered, two-sided move proof. */
  pairs?: PairSpec[];
  /** Strip types from `.ts` heads before the move proof; see test-inventory-type-strip.ts. */
  stripTypes?: boolean;
  /** `--summary`: tolerated findings print their counts but not their source lines. */
  summary?: boolean;
  /** `--no-advisory`: any advisory fails the run, as a pure move requires. */
  noAdvisory?: boolean;
};

export function runTestInventory(options: InventoryOptions): {
  exitCode: number;
  output: string;
} {
  const root = git(options.cwd, ["rev-parse", "--show-toplevel"]).trim();
  const cwd = realpathSync(options.cwd);
  const pairs = (options.pairs ?? []).map((pair) => ({
    base: insideRepo(root, cwd, pair.base),
    head: insideRepo(root, cwd, pair.head),
    symbols: pair.symbols,
    tests: pair.tests,
    blocks: pair.blocks,
    renames: pair.renames,
    dropWrappers: pair.dropWrappers,
    dropMethods: pair.dropMethods,
    intoExisting: pair.intoExisting,
    advisoryRest: pair.advisoryRest,
  }));
  const pairResult =
    pairs.length > 0
      ? proveMoves(pairs, pairSources(root, options.baseRef), {
          stripTypes: options.stripTypes,
          summary: options.summary,
        })
      : undefined;
  const explicit = options.patterns.map((p) => insideRepo(root, cwd, p));
  const pairPaths = pairs.flatMap((pair) => [pair.base, pair.head]);
  const patterns =
    explicit.length > 0 || pairs.length > 0
      ? [...new Set([...explicit, ...pairPaths])]
      : SUITE_GLOBS;
  // A production-only pair needs no test run, and so no base checkout.
  const inventory =
    pairs.length === 0 ||
    explicit.length > 0 ||
    pairPaths.some((path) => TEST_FILE.test(path))
      ? compareScope(
          root,
          options,
          patterns,
          explicit.length > 0 || pairs.length === 0,
        )
      : undefined;
  let output =
    inventory?.text ?? "inventory: no test files in scope; skipped\n";
  const reasons = inventory?.reasons ?? [];
  let ok = inventory?.ok ?? true;
  const move: MoveProof | undefined =
    pairResult ??
    (options.pureMove && inventory?.scoped
      ? proveScopedMove(
          inventory.scoped.base,
          inventory.scoped.head,
          detectRenames(root, options.baseRef),
          options.stripTypes,
          options.summary,
        )
      : undefined);
  if (move) {
    output += move.text;
    reasons.push(...move.reasons);
    ok &&= move.ok;
  }
  const advisory = move?.advisory ?? 0;
  if (options.noAdvisory && advisory > 0) {
    reasons.push(`${advisory} advisory`);
    ok = false;
  }
  if (move?.advisoryKinds) output += `${move.advisoryKinds}\n`;
  output += ok
    ? `RESULT: PASS${advisory > 0 ? ` (${advisory} advisory)` : ""}\n`
    : `RESULT: FAIL (exit 1): ${reasons.join(", ")}\n`;
  return { exitCode: ok ? 0 : 1, output };
}

type Scope = {
  text: string;
  ok: boolean;
  reasons: string[];
  scoped?: { base: SourceFile[]; head: SourceFile[] };
};

// The tests at the base ref against the tests in the working tree. Without
// explicit paths, a scope with no tests is an error; with pairs it is skipped.
function compareScope(
  root: string,
  options: InventoryOptions,
  patterns: string[],
  strict: boolean,
): Scope {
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
          files.filter((f) => TEST_FILE.test(f)),
        ),
        baseSources: options.pureMove ? read(baseRoot, files) : [],
      };
    },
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
    head.filter((f) => TEST_FILE.test(f)),
  );
  if (baseEntries.length === 0 && headEntries.length === 0) {
    if (strict) throw new Error("no tests in scope at base or head");
    return {
      text: "inventory: no test files in scope; skipped\n",
      ok: true,
      reasons: [],
    };
  }
  const report = formatReport({
    baseLabel: options.baseRef,
    base: baseEntries,
    head: headEntries,
  });
  const reasons: string[] = [];
  const missing = report.missing.reduce((sum, entry) => sum + entry.count, 0);
  const added = report.added.reduce((sum, entry) => sum + entry.count, 0);
  if (missing > 0) {
    reasons.push(
      `${missing} ${missing === 1 ? "test" : "tests"} missing at head`,
    );
  }
  if (added > 0) reasons.push(`${added} added at head`);
  return {
    text: `${report.text}scoped files: ${base.length} at base, ${head.length} at head\n`,
    ok: report.equal,
    reasons,
    scoped: { base: baseSources, head: read(root, head) },
  };
}

// Sources for the explicit pairs: the base file from the ref, the head file from
// the working tree.
export function pairSources(root: string, baseRef: string) {
  const commit = git(root, [
    "rev-parse",
    "--verify",
    `${baseRef}^{commit}`,
  ]).trim();
  return {
    baseRef,
    readBase(path: string): string | undefined {
      try {
        return git(root, ["show", `${commit}:${path}`]);
      } catch {
        return undefined;
      }
    },
    readHead(path: string): string | undefined {
      try {
        return readFileSync(join(root, path), "utf8");
      } catch {
        return undefined;
      }
    },
    references: (name: string, parent: string) =>
      memberReferences(root, name, parent),
  };
}

// Patterns are relative to the caller's directory but matched from each root.
export function insideRepo(root: string, cwd: string, pattern: string): string {
  const path = relative(root, resolve(cwd, pattern));
  if (path.startsWith("..") || isAbsolute(path)) {
    throw new Error(`${pattern} is outside the repository`);
  }
  return path;
}

function scope(
  root: string,
  patterns: string[],
): { files: string[]; unmatched: string[] } {
  const matches = patterns.map((pattern) =>
    globSync(pattern, {
      cwd: root,
      exclude: (name) => name === "node_modules",
    }),
  );
  return {
    files: [...new Set(matches.flat())].sort(),
    unmatched: patterns.filter((_, i) => matches[i]?.length === 0),
  };
}

function read(root: string, files: string[]): SourceFile[] {
  return files.map((path) => ({
    path,
    text: readFileSync(join(root, path), "utf8"),
  }));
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
    },
  );
  if (result.error) throw result.error;
  const entries = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Entry);
  // A failing test exits 1 but still reports; no report at all means the run broke.
  if (entries.length === 0 && result.status !== 0) {
    throw new Error(
      `test run in ${root} produced no inventory:\n${result.stderr}`,
    );
  }
  return entries;
}
