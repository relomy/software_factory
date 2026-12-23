// The publisher's update from the base: a merge commit of the base's current tip into the run's commits.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./publication-independent-fixtures.ts";
import { reopenRunRepository } from "./run-repository.ts";
import { workflowPaths } from "./workflow-files-need-human.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// Moves the remote's base on from the run's starting commit with one commit made in the source checkout.
async function moveBase(
  { source }: { source: string },
  path: string,
  text: string,
) {
  await mkdir(join(source, path, ".."), { recursive: true });
  await writeFile(join(source, path), text);
  git(source, "add", "-f", path);
  git(source, "commit", "-q", "-m", `change ${path}`);
  git(source, "push", "-q", "origin", "HEAD");
}

test("a base that moved is merged into the run's commits without rewriting them", async (t) => {
  const f = await fixture(t);
  const base = git(f.source, "branch", "--show-current");
  const head = await f.commitInRun("run\n");
  await moveBase(f, ".github/workflows/factory.yml", "name: moved\n");
  const baseTip = git(f.source, "rev-parse", "HEAD");
  const update = await f.publisher.updateFromBase({
    runRepository: f.runRepository,
    commit: head,
    base,
  });
  assert.equal(update.result, "merged");
  assert.ok(update.result === "merged");
  assert.equal(update.baseTip, baseTip);
  assert.deepEqual(
    git(f.repo, "rev-list", "--parents", "-n", "1", update.commit)
      .split(" ")
      .slice(1),
    [head, baseTip],
  );
  // The run's own diff against the base it now holds has no workflow file, though the merge brought one in.
  const own = await f.publisher.changedFiles({
    startingCommit: baseTip,
    commit: update.commit,
    runRepository: f.runRepository,
    netOnly: true,
  });
  assert.deepEqual(
    own.map((file) => file.path),
    ["f.txt"],
  );
  const listed = await f.publisher.changedFiles({
    startingCommit: f.startingCommit,
    commit: update.commit,
    runRepository: f.runRepository,
  });
  assert.deepEqual(workflowPaths(listed.map((file) => file.path)), [
    ".github/workflows/factory.yml",
  ]);
});

test("a conflict with the base keeps the run's commit and names the files", async (t) => {
  const f = await fixture(t);
  const base = git(f.source, "branch", "--show-current");
  const head = await f.commitInRun("run\n");
  await moveBase(f, "f.txt", "base\n");
  const update = await f.publisher.updateFromBase({
    runRepository: f.runRepository,
    commit: head,
    base,
  });
  assert.equal(update.result, "conflict");
  assert.ok(update.result === "conflict");
  assert.deepEqual(update.files, ["f.txt"]);
  assert.equal(git(f.repo, "rev-parse", "refs/heads/factory-work"), head);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});

test("a commit that already holds the base's tip is up to date", async (t) => {
  const f = await fixture(t);
  const base = git(f.source, "branch", "--show-current");
  git(f.source, "push", "-q", "origin", "HEAD");
  const head = await f.commitInRun("run\n");
  const update = await f.publisher.updateFromBase({
    runRepository: f.runRepository,
    commit: head,
    base,
  });
  assert.equal(update.result, "up-to-date");
});

test("the run repository carries the merge commit, so a saved run at it reopens, and moves back", async (t) => {
  const f = await fixture(t);
  const base = git(f.source, "branch", "--show-current");
  const head = await f.commitInRun("run\n");
  await moveBase(f, "other.txt", "moved\n");
  const update = await f.publisher.updateFromBase({
    runRepository: f.runRepository,
    commit: head,
    base,
  });
  assert.ok(update.result === "merged");
  // The merge is made apart from the task ref: a record of the merge commit would not reopen yet.
  assert.throws(
    () =>
      reopenRunRepository(
        { ...f.runRepository, currentHead: update.commit },
        { git },
      ),
    /recorded task head differs/u,
  );
  f.publisher.moveHead({
    runRepository: f.runRepository,
    from: head,
    to: update.commit,
  });
  assert.equal(
    git(f.repo, "rev-parse", "refs/heads/factory-work"),
    update.commit,
  );
  assert.equal(git(f.repo, "rev-parse", "HEAD"), update.commit);
  assert.equal(git(f.repo, "show", "HEAD:other.txt"), "moved");
  reopenRunRepository(
    { ...f.runRepository, currentHead: update.commit },
    { git },
  );
  f.publisher.moveHead({
    runRepository: f.runRepository,
    from: update.commit,
    to: head,
  });
  assert.equal(git(f.repo, "rev-parse", "refs/heads/factory-work"), head);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), head);
  reopenRunRepository({ ...f.runRepository, currentHead: head }, { git });
});

test("moving the head refuses a workspace that is not at the commit it moves from or holds uncommitted changes", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("run\n");
  assert.throws(
    () =>
      f.publisher.moveHead({
        runRepository: f.runRepository,
        from: f.startingCommit,
        to: head,
      }),
    /is at .* not at/u,
  );
  await writeFile(join(f.repo, "f.txt"), "edited\n");
  assert.throws(
    () =>
      f.publisher.moveHead({
        runRepository: f.runRepository,
        from: head,
        to: f.startingCommit,
      }),
    /uncommitted changes/u,
  );
  assert.equal(git(f.repo, "rev-parse", "HEAD"), head);
});
