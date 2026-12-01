import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BaseAllowanceError,
  readBaseAllowance,
  readComparison,
  readRenames,
} from "./ratchet-base-allowance.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

const gitAt =
  (cwd: string) =>
  (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });

function repository(): string {
  const root = createScratchRepo(mkdtempSync(join(tmpdir(), "ratchet-base-")));
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: root,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  mkdirSync(join(root, "scripts"));
  writeFileSync(
    join(root, "scripts/ratchet-allowance.json"),
    '{"a.ts":{"rule":1}}\n'
  );
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-m", "base"], { cwd: root });
  return root;
}

test("reads the allowance from the configured ref merge-base", (t) => {
  const root = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["checkout", "-b", "work"], { cwd: root });
  writeFileSync(
    join(root, "scripts/ratchet-allowance.json"),
    '{"a.ts":{"rule":2}}\n'
  );
  execFileSync("git", ["commit", "-am", "grow allowance"], { cwd: root });
  execFileSync("git", ["branch", "target", base], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", root], { cwd: root });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", base], {
    cwd: root,
  });
  assert.deepEqual(
    readBaseAllowance({ git: gitAt(root), root, baseRef: "target" }),
    {
      "a.ts": { rule: 1 },
    }
  );
});

test("falls back to the starting commit when there is no remote", (t) => {
  const root = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  writeFileSync(
    join(root, "scripts/ratchet-allowance.json"),
    '{"a.ts":{"rule":2}}\n'
  );
  execFileSync("git", ["commit", "-am", "grow allowance"], { cwd: root });
  assert.deepEqual(
    readBaseAllowance({ git: gitAt(root), root, startingCommit: base }),
    {
      "a.ts": { rule: 1 },
    }
  );
});

test("detects a committed rename from the starting commit", (t) => {
  const root = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  execFileSync(
    "git",
    ["mv", "scripts/ratchet-allowance.json", "scripts/moved.json"],
    {
      cwd: root,
    }
  );
  execFileSync("git", ["commit", "-am", "move allowance"], { cwd: root });
  assert.deepEqual(
    readRenames({ git: gitAt(root), root, startingCommit: base }),
    [{ from: "scripts/ratchet-allowance.json", to: "scripts/moved.json" }]
  );
});

test("uses the checked-in allowance when HEAD does not exist yet", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ratchet-base-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  createScratchRepo(root);
  mkdirSync(join(root, "scripts"));
  writeFileSync(
    join(root, "scripts/ratchet-allowance.json"),
    '{"a.ts":{"rule":2}}\n'
  );
  assert.deepEqual(readBaseAllowance({ git: gitAt(root), root }), {
    "a.ts": { rule: 2 },
  });
});

test("fails closed with a one-line message when the base ref is missing", (t) => {
  const root = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["remote", "add", "origin", root], { cwd: root });
  assert.throws(
    () => readBaseAllowance({ git: gitAt(root), root, baseRef: "origin/main" }),
    (error: unknown) =>
      error instanceof BaseAllowanceError &&
      !error.message.includes("\n") &&
      error.message.includes("origin/main") &&
      error.message.includes("RATCHET_BASE_REF") &&
      error.message.includes("fetch")
  );
  assert.throws(
    () => readRenames({ git: gitAt(root), root, baseRef: "origin/main" }),
    (error: unknown) =>
      error instanceof BaseAllowanceError &&
      !error.message.includes("\n") &&
      error.message.includes("cannot find a merge-base with origin/main")
  );
});

test("lists the files that differ from the base in the tree being checked", (t) => {
  const root = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = gitAt(root);
  const original = "export const original = true;\n";
  writeFileSync(join(root, "a.ts"), original);
  git("add", "a.ts");
  git("commit", "-qm", "add the original file");
  const base = git("rev-parse", "HEAD").trim();
  const options = { git, root, baseRef: base };
  git("mv", "a.ts", "moved.ts");
  git("commit", "-qm", "rename the original file");
  writeFileSync(join(root, "staged.ts"), "export {};\n");
  git("add", "staged.ts");
  writeFileSync(join(root, "staged.ts"), "export const unstaged = true;\n");
  writeFileSync(join(root, "untracked.ts"), "export {};\n");
  const dirty = original + "\n";
  writeFileSync(join(root, "moved.ts"), dirty);
  const committed = readComparison(options, {
    mode: "--committed",
    revision: base,
  });
  assert.deepEqual([...(committed.counts.changed ?? [])], ["moved.ts"]);
  const rename = committed.renames.find(({ to }) => to === "moved.ts");
  assert.deepEqual(rename, { from: "a.ts", to: "moved.ts" });
  assert.ok(rename);
  assert.equal(committed.counts.base(rename.from), original);
  assert.deepEqual(committed.baseAllowance[rename.from], { rule: 1 });
  assert.equal(committed.counts.base("moved.ts"), undefined);
  assert.equal(committed.counts.head("moved.ts"), original);
  assert.equal(committed.counts.head("staged.ts"), undefined);
  assert.equal(committed.counts.head("untracked.ts"), undefined);
  const index = readComparison(options, { mode: "--staged" });
  assert.deepEqual([...(index.counts.changed ?? [])], ["staged.ts"]);
  assert.equal(index.counts.head("staged.ts"), "export {};\n");
  const worktree = readComparison(options, { mode: "--check" });
  assert.deepEqual([...(worktree.counts.changed ?? [])].sort(), [
    "moved.ts",
    "staged.ts",
    "untracked.ts",
  ]);
  assert.equal(
    worktree.counts.head("staged.ts"),
    "export const unstaged = true;\n"
  );
  assert.equal(worktree.counts.head("moved.ts"), dirty);
});

test("the changed files are unknown without a base and fail closed when Git cannot list them", (t) => {
  const empty = mkdtempSync(join(tmpdir(), "ratchet-base-empty-"));
  const root = repository();
  t.after(() => {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  createScratchRepo(empty);
  mkdirSync(join(empty, "scripts"));
  writeFileSync(join(empty, "scripts/ratchet-allowance.json"), "{}\n");
  assert.equal(
    readComparison({ git: gitAt(empty), root: empty }, { mode: "--check" })
      .counts.changed,
    undefined
  );
  const git = gitAt(root);
  const broken = (...args: string[]) => {
    if (args[0] === "diff" && args.includes("--name-only")) {
      throw new Error("diff failed");
    }
    return git(...args);
  };
  assert.throws(
    () => readComparison({ git: broken, root }, { mode: "--staged" }),
    (error: unknown) =>
      error instanceof BaseAllowanceError &&
      !error.message.includes("\n") &&
      error.message.includes("cannot list the files changed")
  );
});

test("a committed comparison reads the merge-base with HEAD and fails closed without one", (t) => {
  const root = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = gitAt(root);
  git("checkout", "-qb", "work");
  writeFileSync(join(root, "work.ts"), "export {};\n");
  git("add", "work.ts");
  git("commit", "-qm", "pull request work");
  git("checkout", "-q", "main");
  writeFileSync(
    join(root, "scripts/ratchet-allowance.json"),
    '{"a.ts":{"rule":2}}\n'
  );
  git("commit", "-qam", "main moves on");
  const tip = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", "work");
  writeFileSync(join(root, "scripts/ratchet-allowance.json"), "{}\n");
  writeFileSync(join(root, "dirty.js"), "export {};\n");
  git("add", "dirty.js");
  const comparison = readComparison(
    { git, root },
    { mode: "--committed", revision: tip }
  );
  assert.deepEqual(comparison.baseAllowance, { "a.ts": { rule: 1 } });
  assert.deepEqual(comparison.allowance(), { "a.ts": { rule: 1 } });
  assert.deepEqual(comparison.trackedJavaScript(), []);
  assert.deepEqual([...(comparison.counts.changed ?? [])], ["work.ts"]);
  const noMergeBase = (...args: string[]) => {
    if (args[0] === "merge-base") throw new Error("no merge base");
    return git(...args);
  };
  assert.throws(
    () =>
      readComparison(
        { root, git: noMergeBase },
        { mode: "--committed", revision: tip }
      ),
    (error: unknown) =>
      error instanceof BaseAllowanceError &&
      !error.message.includes("\n") &&
      error.message.includes("cannot find a merge-base of")
  );
});
