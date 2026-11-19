// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  initializeRunRepository,
  reopenRunRepository,
} from "./run-repository.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function sourceWith(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "factory-run-repo-verify-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  git(root, "init", "-q", "-b", "main", source);
  git(source, "config", "user.email", "factory@example.invalid");
  git(source, "config", "user.name", "Factory Test");
  await writeFile(join(source, "f.txt"), "one\n");
  for (const [path, content] of Object.entries(files)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await mkdir(join(source, path, ".."), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(join(source, path), content);
  }
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  return { root, source, startingCommit: git(source, "rev-parse", "HEAD") };
}

const initialize = (f) =>
  initializeRunRepository({
    sourcePath: f.source,
    startingCommit: f.startingCommit,
    runId: "run-1",
    taskId: "issue-8",
    taskRef: "refs/heads/factory-work",
    directory: join(f.root, "runtime"),
    git,
    record: async () => {},
  });

test("a per-phase reopen skips the full object check that initialization and recovery run", async (t) => {
  const f = await sourceWith(t);
  const storage = await initialize(f);
  const calls = [];
  const spy = (cwd, ...args) => {
    calls.push(args[0]);
    return git(cwd, ...args);
  };

  reopenRunRepository(storage, { git: spy, full: false });
  assert.equal(calls.includes("fsck"), false);
  // Ownership and head checks still run on the cheap path.
  assert.equal(calls.includes("rev-parse"), true);

  calls.length = 0;
  reopenRunRepository(storage, { git: spy });
  assert.equal(calls.includes("fsck"), true);
});

test("the cheap reopen still rejects drift from the recorded head", async (t) => {
  const f = await sourceWith(t);
  const storage = await initialize(f);
  git(
    storage.repositoryPath,
    "config",
    "user.email",
    "factory@example.invalid"
  );
  git(storage.repositoryPath, "config", "user.name", "Factory Test");
  git(storage.repositoryPath, "commit", "-q", "--allow-empty", "-m", "drift");
  git(
    storage.repositoryPath,
    "update-ref",
    storage.taskRef,
    git(storage.repositoryPath, "rev-parse", "HEAD")
  );
  assert.throws(
    () => reopenRunRepository(storage, { git, full: false }),
    /recorded task head differs/u
  );
});

test("publication recovery restores only an absent task branch with the matching retained ref", async (t) => {
  const f = await sourceWith(t);
  const storage = await initialize(f);
  const { repositoryPath: path, taskRef, currentHead } = storage;
  const retainedRef = `refs/factory/publication/${currentHead}`;
  const workspace = join(path, "task");
  git(path, "worktree", "add", workspace, taskRef.replace("refs/heads/", ""));
  const saved = { ...storage, taskWorkspace: workspace };
  await writeFile(join(workspace, "untracked.txt"), "retained work\n");
  git(path, "update-ref", "-d", taskRef, currentHead);
  const recover = () =>
    reopenRunRepository(saved, { git, retainedRef, restoreTaskRef: true });

  assert.throws(recover, /storage retained/u);
  git(path, "update-ref", retainedRef, currentHead);
  reopenRunRepository(saved, { git, retainedRef, full: false });
  assert.throws(() => git(path, "show-ref", "--verify", "--quiet", taskRef), {
    status: 1,
  });
  assert.equal(recover().currentHead, currentHead);
  assert.equal(git(workspace, "rev-parse", "HEAD"), currentHead);
  assert.match(git(workspace, "status", "--short"), /untracked\.txt/u);

  const blob = git(path, "rev-parse", `${currentHead}:f.txt`);
  git(path, "update-ref", "-d", taskRef, currentHead);
  git(path, "update-ref", retainedRef, blob, currentHead);
  assert.throws(recover, /retained publication ref differs/u);
  git(path, "update-ref", retainedRef, currentHead, blob);
  git(path, "symbolic-ref", taskRef, "refs/heads/missing");
  assert.throws(recover, /recorded task ref is symbolic/u);
  assert.equal(git(path, "symbolic-ref", taskRef), "refs/heads/missing");
  git(path, "symbolic-ref", "--delete", taskRef);
  const conflict = git(
    path,
    "commit-tree",
    `${currentHead}^{tree}`,
    "-m",
    "conflict"
  );
  git(path, "update-ref", taskRef, conflict);
  assert.throws(recover, /recorded task head differs/u);
  assert.equal(git(path, "rev-parse", taskRef), conflict);
});

test("LFS in a .gitattributes under a path git quotes is still refused as LFS", async (t) => {
  const f = await sourceWith(t, {
    "dir with space/é/.gitattributes": "*.bin filter=lfs diff=lfs merge=lfs\n",
  });
  await assert.rejects(initialize(f), /do not yet support submodules or LFS/u);
});
