// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  initializeRunRepository,
  reconcileRunRepository,
} from "./run-repository.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "factory-reconcile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  git(root, "init", "-q", "-b", "main", source);
  git(source, "config", "user.email", "factory@example.invalid");
  git(source, "config", "user.name", "Factory Test");
  await writeFile(join(source, "f.txt"), "one\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  const startingCommit = git(source, "rev-parse", "HEAD");
  const metadata = await initializeRunRepository({
    sourcePath: source,
    startingCommit,
    runId: "run-1",
    taskId: "issue-8",
    taskRef: "refs/heads/factory-work",
    directory: join(root, "runtime"),
    git,
    record: async () => {},
  });
  const repo = metadata.repositoryPath;
  git(repo, "config", "user.email", "factory@example.invalid");
  git(repo, "config", "user.name", "Factory Test");
  // The task ref is what a model's commit moves; the detached checkout moves with it as in a task worktree.
  const commit = async (text) => {
    await writeFile(join(repo, "f.txt"), text);
    git(repo, "commit", "-q", "-am", text.trim());
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", metadata.taskRef, head);
    return head;
  };
  return { metadata, repo, commit, startingCommit };
}

test("a task head that moved ahead of the recorded head is adopted when it descends from it", async (t) => {
  const f = await fixture(t);
  assert.equal(
    reconcileRunRepository(f.metadata, { git }).currentHead,
    f.startingCommit
  );
  const ahead = await f.commit("two\n");
  const reconciled = reconcileRunRepository(f.metadata, { git });
  assert.equal(reconciled.currentHead, ahead);
  assert.equal(f.metadata.currentHead, f.startingCommit);
});

test("a task head that does not descend from the recorded head is refused with the storage retained", async (t) => {
  const f = await fixture(t);
  const recorded = await f.commit("two\n");
  git(f.repo, "checkout", "-q", "--detach", f.startingCommit);
  await writeFile(join(f.repo, "f.txt"), "diverged\n");
  git(f.repo, "commit", "-q", "-am", "diverged");
  git(
    f.repo,
    "update-ref",
    f.metadata.taskRef,
    git(f.repo, "rev-parse", "HEAD")
  );
  assert.throws(
    () =>
      reconcileRunRepository({ ...f.metadata, currentHead: recorded }, { git }),
    /does not descend from the recorded head .*storage retained/u
  );
  assert.equal(await readFile(join(f.repo, "f.txt"), "utf8"), "diverged\n");
});
