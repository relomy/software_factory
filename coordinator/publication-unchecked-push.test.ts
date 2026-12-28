// The git writer's two reads and writes for a run that ended at its deadline: the commits on the task ref after the
// published commit, and their push with no validation, leased on the commit the pull request is at.
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, ref } from "./publication-independent-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const runRepository = (f: Awaited<ReturnType<typeof fixture>>) => ({
  ...f.runRepository,
  taskRef: "refs/heads/factory-work",
});

test("the commits after the published one are listed oldest first with their subjects", async (t) => {
  const f = await fixture(t);
  await f.commitInRun("two\n");
  await f.commitInRun("three\n");
  const commits = await f.publisher.unpushedCommits({
    ancestor: f.startingCommit,
    runRepository: runRepository(f),
  });
  assert.deepEqual(
    commits.map(({ subject }) => subject),
    ["two", "three"],
  );
  const head = git(f.repo, "rev-parse", "HEAD");
  assert.equal(commits.at(-1)?.sha, head);
  assert.deepEqual(
    await f.publisher.unpushedCommits({
      ancestor: head,
      runRepository: runRepository(f),
    }),
    [],
  );
});

test("an unchecked push moves the branch that is at the expected commit, and refuses one that moved", async (t) => {
  const f = await fixture(t);
  git(f.repo, "push", "-q", f.remote, `${f.startingCommit}:${ref}`);
  const head = await f.commitInRun("two\n");
  await f.publisher.pushUnchecked({
    branch: "factory/issue-8",
    commit: head,
    expectedRemoteSha: f.startingCommit,
    runRepository: runRepository(f),
    timeoutMs: 30_000,
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  const next = await f.commitInRun("three\n");
  await assert.rejects(
    f.publisher.pushUnchecked({
      branch: "factory/issue-8",
      commit: next,
      expectedRemoteSha: f.startingCommit,
      runRepository: runRepository(f),
      timeoutMs: 30_000,
    }),
  );
  assert.equal(git(f.remote, "rev-parse", ref), head);
});

test("an unchecked push refuses a commit that does not descend from the published one", async (t) => {
  const f = await fixture(t);
  git(f.repo, "push", "-q", f.remote, `${f.startingCommit}:${ref}`);
  // The fix turn amended the published commit: the task ref no longer builds on it.
  git(f.repo, "commit", "-q", "--amend", "-m", "amended");
  const amended = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "update-ref", "refs/heads/factory-work", amended);
  await assert.rejects(
    f.publisher.pushUnchecked({
      branch: "factory/issue-8",
      commit: amended,
      expectedRemoteSha: f.startingCommit,
      runRepository: runRepository(f),
      timeoutMs: 30_000,
    }),
    /does not descend from the published commit/u,
  );
  assert.equal(git(f.remote, "rev-parse", ref), f.startingCommit);
});
