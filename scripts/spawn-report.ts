// Compares the processes each test file started with the checked-in allowance
// (scripts/spawn-allowance.json). The unit runner records the counts
// (scripts/run-unit-tests/spawn-count-preload.ts) and prints this report after
// the run. On a clean tree a file over its allowance, or with spawns and no
// entry, fails the run (checkSpawns); "under" never does.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitChildEnv } from "../coordinator/git-env.ts";

export type SpawnCounts = Record<string, number>;
export type SpawnAllowance = Record<string, number>;

interface Entry {
  file: string;
  count: number;
  allowed: number;
}

export interface SpawnComparison {
  files: number;
  total: number;
  allowedTotal: number;
  over: Entry[];
  under: Entry[];
  missing: Array<{ file: string; count: number }>;
}

export const SPAWN_ALLOWANCE_PATH = join(
  import.meta.dirname,
  "spawn-allowance.json",
);

const LISTED = 10;

// One record file per test file, one line per process started.
export function readSpawnCounts(dir: string): SpawnCounts {
  const counts: SpawnCounts = {};
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return counts;
  }
  for (const name of names) {
    const lines = readFileSync(join(dir, name), "utf8").split("\n");
    counts[decodeURIComponent(name)] = lines.filter(Boolean).length;
  }
  return counts;
}

// Compares the files that ran. A file with no record started nothing, so a file
// with no entry is allowed none; an entry for a file that did not run is not judged.
export function compareSpawnCounts(
  counts: SpawnCounts,
  allowance: SpawnAllowance,
  ran: string[],
): SpawnComparison {
  const comparison: SpawnComparison = {
    files: ran.length,
    total: 0,
    allowedTotal: 0,
    over: [],
    under: [],
    missing: [],
  };
  for (const file of ran) {
    const count = counts[file] ?? 0;
    const allowed = allowance[file];
    comparison.total += count;
    comparison.allowedTotal += allowed ?? 0;
    if (allowed === undefined) {
      if (count > 0) comparison.missing.push({ file, count });
    } else if (count > allowed) {
      comparison.over.push({ file, count, allowed });
    } else if (count < allowed) {
      comparison.under.push({ file, count, allowed });
    }
  }
  const byDifference = (a: Entry, b: Entry) =>
    Math.abs(b.count - b.allowed) - Math.abs(a.count - a.allowed) ||
    a.file.localeCompare(b.file);
  comparison.over.sort(byDifference);
  comparison.under.sort(byDifference);
  comparison.missing.sort(
    (a, b) => b.count - a.count || a.file.localeCompare(b.file),
  );
  return comparison;
}

function section(title: string, lines: string[]): string[] {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, LISTED).map((line) => `  ${line}`);
  if (lines.length > LISTED) {
    shown.push(`  ... and ${lines.length - LISTED} more`);
  }
  return [title, ...shown];
}

export type TreeState = "clean" | "dirty" | "unknown";

// Some tests probe the source checkout, so a tree with uncommitted changes starts
// more git processes than the clean tree the allowance came from. One
// `git status --porcelain` (tracked changes and untracked files, nothing ignored)
// answers it, run with the git the caller names (the runner passes the one its
// tests use). Anything git cannot answer (an error, a timeout, no binary, no
// repository) is "unknown", which is treated like dirty: not comparable.
export function treeState(cwd: string, git = "git"): TreeState {
  try {
    const status = execFileSync(git, ["status", "--porcelain"], {
      cwd,
      env: gitChildEnv(),
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return status.trim() === "" ? "clean" : "dirty";
  } catch {
    return "unknown";
  }
}

export const NOT_COMPARABLE: Record<Exclude<TreeState, "clean">, string> = {
  dirty: "dirty tree",
  unknown: "tree state unknown",
};

export function formatSpawnReport(
  comparison: SpawnComparison,
  { tree = "clean" }: { tree?: TreeState } = {},
): string {
  const { over, under, missing } = comparison;
  const reason = tree === "clean" ? undefined : NOT_COMPARABLE[tree];
  const entry = ({ file, count, allowed }: Entry) =>
    `${file} ${count} (allowed ${allowed})`;
  return `${[
    `spawns: ${comparison.total} from ${comparison.files} files · allowance ${comparison.allowedTotal} · over ${over.length}${reason !== undefined && over.length > 0 ? ` (${reason})` : ""} · under ${under.length} · no entry ${missing.length}`,
    ...section(
      reason === undefined
        ? "over allowance:"
        : `over allowance (not comparable, ${reason}):`,
      over.map(entry),
    ),
    ...section(
      "no allowance entry:",
      missing.map(({ file, count }) => `${file} ${count}`),
    ),
    ...section("under allowance, largest drops:", under.map(entry)),
  ].join("\n")}\n`;
}

// The allowance after a run: entries of files that ran are replaced by what they
// started (none, when they started nothing), entries of files that did not run
// stay while the file exists.
export function updatedAllowance(
  existing: SpawnAllowance,
  counts: SpawnCounts,
  ran: string[],
  exists: (file: string) => boolean = existsSync,
): SpawnAllowance {
  const next: SpawnAllowance = {};
  const ranFiles = new Set(ran);
  for (const [file, allowed] of Object.entries(existing)) {
    if (!ranFiles.has(file) && exists(file)) next[file] = allowed;
  }
  for (const file of ran) {
    const count = counts[file] ?? 0;
    if (count > 0) next[file] = count;
  }
  return Object.fromEntries(
    Object.entries(next).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function readAllowance(path: string): SpawnAllowance {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as SpawnAllowance;
}

// What an agent does when the check fails. Printed with the failure.
export const SPAWN_CHECK_GUIDANCE = [
  "spawn check failed: the files above started more processes than scripts/spawn-allowance.json allows (a file with no entry is allowed none).",
  "1. Confirm the overage on a clean tree. CI's list is authoritative; a focused run may miss files.",
  "2. Find the cause. One test file grew: look at its new tests. Many files moved by a similar amount: a shared production or fixture path now starts a process per run.",
  "3. Intended growth: run `npm run test:spawn-allowance` from a full run on a clean tree, commit the result with the causing change, and give the cause in one line in the PR body.",
  "4. Unintended growth: fix it (repeated or uncached git calls, a fixture building a repo from scratch instead of createScratchRepo's template, retry or poll loops spawning per attempt, a production call tests could inject).",
  "Never hand-edit the numbers.",
].join("\n");

export interface SpawnCheck {
  report: string;
  failed: boolean;
}

// The report plus the verdict. Only a clean tree can fail: a dirty or unknown
// tree is not comparable. Writing the allowance (update) is not a check. An
// allowance that cannot be read or compared fails a clean tree too, so a broken
// counter cannot quietly switch the gate off; the escape hatch is the explicit
// --no-spawn-count.
export function checkSpawns({
  dir,
  files,
  allowancePath = SPAWN_ALLOWANCE_PATH,
  update = false,
  exists,
  tree = "clean",
}: {
  dir: string;
  files: string[];
  allowancePath?: string;
  update?: boolean;
  exists?: (file: string) => boolean;
  tree?: TreeState;
}): SpawnCheck {
  if (update && tree !== "clean") {
    return {
      report: `spawn allowance not updated: refusing to write counts from a tree that is not clean (${NOT_COMPARABLE[tree]})\n`,
      failed: false,
    };
  }
  const enforced = tree === "clean" && !update;
  try {
    const counts = readSpawnCounts(dir);
    let allowance = readAllowance(allowancePath);
    if (update) {
      allowance = updatedAllowance(allowance, counts, files, exists);
      writeFileSync(allowancePath, `${JSON.stringify(allowance, null, 2)}\n`);
    }
    const comparison = compareSpawnCounts(counts, allowance, files);
    const report = formatSpawnReport(comparison, { tree });
    const failed =
      enforced && (comparison.over.length > 0 || comparison.missing.length > 0);
    return {
      report: failed ? `${report}${SPAWN_CHECK_GUIDANCE}\n` : report,
      failed,
    };
  } catch (error) {
    return {
      report: `spawn allowance unreadable: ${error instanceof Error ? error.message : String(error)}\n`,
      failed: enforced,
    };
  }
}

export function reportSpawns(options: Parameters<typeof checkSpawns>[0]) {
  return checkSpawns(options).report;
}
