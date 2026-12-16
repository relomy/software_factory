import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";
import {
  checkSpawns,
  compareSpawnCounts,
  formatSpawnReport,
  treeState,
  readSpawnCounts,
  reportSpawns,
  updatedAllowance,
} from "./spawn-report.ts";

function scratch(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "spawn-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeCounts(dir: string, counts: Record<string, number>) {
  mkdirSync(dir, { recursive: true });
  for (const [file, count] of Object.entries(counts)) {
    writeFileSync(
      join(dir, encodeURIComponent(file)),
      "spawnSync\tgit\n".repeat(count),
    );
  }
}

test("reads the count of each test file from its record", (t) => {
  const dir = join(scratch(t), "counts");
  writeCounts(dir, { "scripts/a.test.ts": 3, "coordinator/b.test.mjs": 1 });
  assert.deepEqual(readSpawnCounts(dir), {
    "scripts/a.test.ts": 3,
    "coordinator/b.test.mjs": 1,
  });
});

test("reading a directory that does not exist counts nothing", (t) => {
  assert.deepEqual(readSpawnCounts(join(scratch(t), "none")), {});
});

test("sorts the files that ran into over, under, equal and without an entry", () => {
  const comparison = compareSpawnCounts(
    {
      "over.test.ts": 12,
      "under.test.ts": 4,
      "equal.test.ts": 7,
      "new.test.ts": 5,
    },
    {
      "over.test.ts": 10,
      "under.test.ts": 9,
      "equal.test.ts": 7,
      "gone.test.ts": 3,
    },
    [
      "over.test.ts",
      "under.test.ts",
      "equal.test.ts",
      "new.test.ts",
      "quiet.test.ts",
    ],
  );
  assert.deepEqual(comparison.over, [
    { file: "over.test.ts", count: 12, allowed: 10 },
  ]);
  assert.deepEqual(comparison.under, [
    { file: "under.test.ts", count: 4, allowed: 9 },
  ]);
  assert.deepEqual(comparison.missing, [{ file: "new.test.ts", count: 5 }]);
  assert.equal(comparison.files, 5);
  assert.equal(comparison.total, 28);
});

test("a file that started nothing and has no entry is within its allowance of zero", () => {
  const comparison = compareSpawnCounts({}, {}, ["quiet.test.ts"]);
  assert.deepEqual(comparison.missing, []);
  assert.deepEqual(comparison.over, []);
});

test("an allowance entry for a file that did not run is ignored", () => {
  const comparison = compareSpawnCounts(
    { "a.test.ts": 1 },
    { "a.test.ts": 1, "b.test.ts": 99 },
    ["a.test.ts"],
  );
  assert.equal(comparison.allowedTotal, 1);
});

test("the report names files over allowance and without an entry, and totals", () => {
  const comparison = compareSpawnCounts(
    { "over.test.ts": 12, "new.test.ts": 5, "under.test.ts": 1 },
    { "over.test.ts": 10, "under.test.ts": 9 },
    ["over.test.ts", "new.test.ts", "under.test.ts"],
  );
  assert.equal(
    formatSpawnReport(comparison),
    [
      "spawns: 18 from 3 files · allowance 19 · over 1 · under 1 · no entry 1",
      "over allowance:",
      "  over.test.ts 12 (allowed 10)",
      "no allowance entry:",
      "  new.test.ts 5",
      "under allowance, largest drops:",
      "  under.test.ts 1 (allowed 9)",
      "",
    ].join("\n"),
  );
});

test("a run within its allowance prints one line", () => {
  const comparison = compareSpawnCounts(
    { "a.test.ts": 2 },
    { "a.test.ts": 2 },
    ["a.test.ts"],
  );
  assert.equal(
    formatSpawnReport(comparison),
    "spawns: 2 from 1 files · allowance 2 · over 0 · under 0 · no entry 0\n",
  );
});

test("each list is capped, with the rest counted", () => {
  const counts: Record<string, number> = {};
  const files: string[] = [];
  for (let index = 0; index < 13; index += 1) {
    const file = `f${String(index).padStart(2, "0")}.test.ts`;
    counts[file] = 1;
    files.push(file);
  }
  const lines = formatSpawnReport(compareSpawnCounts(counts, {}, files)).split(
    "\n",
  );
  assert.equal(lines.filter((line) => line.startsWith("  f")).length, 10);
  assert.ok(lines.includes("  ... and 3 more"), lines.join("\n"));
});

test("regenerating replaces the entries of files that ran, keeps the others that still exist and drops the quiet and the gone", () => {
  const allowance = updatedAllowance(
    {
      "ran.test.ts": 9,
      "quiet.test.ts": 4,
      "kept.test.ts": 6,
      "gone.test.ts": 2,
    },
    { "ran.test.ts": 3, "new.test.ts": 1 },
    ["ran.test.ts", "quiet.test.ts", "new.test.ts"],
    (file) => file !== "gone.test.ts",
  );
  assert.deepEqual(allowance, {
    "kept.test.ts": 6,
    "new.test.ts": 1,
    "ran.test.ts": 3,
  });
  assert.deepEqual(Object.keys(allowance), [
    "kept.test.ts",
    "new.test.ts",
    "ran.test.ts",
  ]);
});

test("reports a run against the allowance file and never throws for a missing one", (t) => {
  const root = scratch(t);
  const dir = join(root, "counts");
  writeCounts(dir, { "a.test.ts": 2 });
  const report = reportSpawns({
    dir,
    files: ["a.test.ts"],
    allowancePath: join(root, "absent.json"),
  });
  assert.match(
    report,
    /^spawns: 2 from 1 files · allowance 0 · over 0 · under 0 · no entry 1\n/u,
  );
});

test("updating writes the allowance file, sorted, and reports against it", (t) => {
  const root = scratch(t);
  const dir = join(root, "counts");
  writeCounts(dir, { "b.test.ts": 2, "a.test.ts": 1 });
  const allowancePath = join(root, "allowance.json");
  const report = reportSpawns({
    dir,
    files: ["b.test.ts", "a.test.ts"],
    allowancePath,
    update: true,
    exists: () => true,
  });
  assert.equal(
    readFileSync(allowancePath, "utf8"),
    `${JSON.stringify({ "a.test.ts": 1, "b.test.ts": 2 }, null, 2)}\n`,
  );
  assert.match(
    report,
    /^spawns: 3 from 2 files · allowance 3 · over 0 · under 0 · no entry 0\n/u,
  );
});

test("a corrupt allowance file is reported as such and does not throw", (t) => {
  const root = scratch(t);
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, "{ not json");
  const report = reportSpawns({
    dir: join(root, "counts"),
    files: ["a.test.ts"],
    allowancePath,
  });
  assert.match(report, /^spawn allowance unreadable: /u);
});

test("on a dirty tree the files over allowance are labelled not comparable, not as growth", () => {
  const comparison = compareSpawnCounts(
    { "over.test.ts": 12 },
    { "over.test.ts": 10 },
    ["over.test.ts"],
  );
  assert.equal(
    formatSpawnReport(comparison, { tree: "dirty" }),
    [
      "spawns: 12 from 1 files · allowance 10 · over 1 (dirty tree) · under 0 · no entry 0",
      "over allowance (not comparable, dirty tree):",
      "  over.test.ts 12 (allowed 10)",
      "",
    ].join("\n"),
  );
});

test("a tree is dirty with a modified, staged or untracked file, and clean otherwise", (t) => {
  const repo = createScratchRepo(join(scratch(t), "repo"));
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "a");
  assert.equal(treeState(repo), "clean");
  writeFileSync(join(repo, "untracked.txt"), "x\n");
  assert.equal(treeState(repo), "dirty");
  rmSync(join(repo, "untracked.txt"));
  writeFileSync(join(repo, "a.txt"), "changed\n");
  assert.equal(treeState(repo), "dirty");
  git(repo, "add", "a.txt");
  assert.equal(treeState(repo), "dirty");
});

test("a directory that is not a repository, or a git that cannot run, is unknown", (t) => {
  const root = scratch(t);
  assert.equal(treeState(root), "unknown");
  const repo = createScratchRepo(join(root, "repo"));
  assert.equal(treeState(repo, join(root, "no-such-git")), "unknown");
});

test("an unknown tree is labelled not comparable too", () => {
  const comparison = compareSpawnCounts(
    { "over.test.ts": 12 },
    { "over.test.ts": 10 },
    ["over.test.ts"],
  );
  assert.equal(
    formatSpawnReport(comparison, { tree: "unknown" }),
    [
      "spawns: 12 from 1 files · allowance 10 · over 1 (tree state unknown) · under 0 · no entry 0",
      "over allowance (not comparable, tree state unknown):",
      "  over.test.ts 12 (allowed 10)",
      "",
    ].join("\n"),
  );
});

test("an update is refused unless the tree is clean, and writes nothing", (t) => {
  const root = scratch(t);
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, '{"a.test.ts": 1}\n');
  for (const tree of ["dirty", "unknown"] as const) {
    const report = reportSpawns({
      dir: join(root, "none"),
      files: ["a.test.ts"],
      allowancePath,
      update: true,
      tree,
    });
    assert.match(report, /refus.*(dirty tree|tree state unknown)/iu, report);
    assert.equal(readFileSync(allowancePath, "utf8"), '{"a.test.ts": 1}\n');
  }
});

// The check: on a clean tree a file over its allowance, or with spawns and no
// entry, fails the run; nothing else does.
function checked(
  t: test.TestContext,
  counts: Record<string, number>,
  allowance: Record<string, number>,
  options: { tree?: "clean" | "dirty" | "unknown"; update?: boolean } = {},
) {
  const root = scratch(t);
  const dir = join(root, "counts");
  writeCounts(dir, counts);
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, JSON.stringify(allowance));
  return checkSpawns({
    dir,
    files: Object.keys(counts),
    allowancePath,
    exists: () => true,
    ...options,
  });
}

test("a clean tree fails a file over its allowance and says what to do", (t) => {
  const { failed, report } = checked(t, { "a.test.ts": 4 }, { "a.test.ts": 3 });
  assert.equal(failed, true);
  assert.match(report, /over 1 /u);
  assert.match(report, /spawn check failed/iu);
  assert.match(report, /confirm .*clean tree/iu);
  assert.match(report, /CI's list is authoritative/u);
  assert.match(report, /one test file grew/iu);
  assert.match(report, /many files .*shared production or fixture path/iu);
  assert.match(report, /npm run test:spawn-allowance/u);
  assert.match(report, /cause in one line in the PR body/u);
  assert.match(report, /createScratchRepo/u);
  assert.match(report, /never hand-edit/iu);
});

test("a clean tree fails a file with spawns and no entry, as allowance 0", (t) => {
  const { failed, report } = checked(t, { "new.test.ts": 1 }, {});
  assert.equal(failed, true);
  assert.match(report, /no entry 1/u);
  assert.match(report, /npm run test:spawn-allowance/u);
});

test("a clean tree passes files at or under their allowance, and files that started nothing", (t) => {
  const { failed, report } = checked(
    t,
    { "same.test.ts": 3, "less.test.ts": 1 },
    { "same.test.ts": 3, "less.test.ts": 5 },
  );
  assert.equal(failed, false);
  assert.doesNotMatch(report, /spawn check failed/iu);
});

test("a dirty or unknown tree never fails the check, whatever is over", (t) => {
  for (const tree of ["dirty", "unknown"] as const) {
    const { failed, report } = checked(
      t,
      { "a.test.ts": 9, "new.test.ts": 2 },
      { "a.test.ts": 1 },
      { tree },
    );
    assert.equal(failed, false, tree);
    assert.doesNotMatch(report, /spawn check failed/iu);
  }
});

test("writing the allowance never fails the check", (t) => {
  const { failed } = checked(t, { "a.test.ts": 9 }, {}, { update: true });
  assert.equal(failed, false);
});

test("an allowance that cannot be read fails a clean tree, not a dirty one", (t) => {
  const root = scratch(t);
  const allowancePath = join(root, "allowance.json");
  writeFileSync(allowancePath, "{ not json");
  const run = (tree: "clean" | "dirty") =>
    checkSpawns({
      dir: join(root, "counts"),
      files: ["a.test.ts"],
      allowancePath,
      tree,
    });
  assert.equal(run("clean").failed, true);
  assert.match(run("clean").report, /^spawn allowance unreadable: /u);
  assert.equal(run("dirty").failed, false);
});
