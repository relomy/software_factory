// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { publishDraftPullRequest } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { fixture, ref } from "./publication-independent-fixtures.ts";
import { fakeTracker, reviewable } from "./publication-fixtures.ts";
import type { Call } from "./publication-fixtures.ts";

test("initial publication force-replaces the remote branch and updates lease against the expected head", async (t) => {
  const f = await fixture(t);
  git(f.source, "push", "-q", "origin", `${f.startingCommit}:${ref}`);
  const first = await f.commitInRun("two\n");
  const call = (commit: string, extra: { expectedRemoteSha?: string } = {}) =>
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      ...extra,
    });
  // A branch left by an earlier attempt that is not an ancestor is replaced by the initial force push.
  git(f.source, "commit", "-q", "--allow-empty", "-m", "stray");
  git(f.source, "push", "-q", "--force", "origin", `HEAD:${ref}`);
  await call(first);
  assert.equal(git(f.remote, "rev-parse", ref), first);
  const second = await f.commitInRun("three\n");
  await assert.rejects(call(second, { expectedRemoteSha: f.startingCommit }));
  assert.equal(git(f.remote, "rev-parse", ref), first);
  await call(second, { expectedRemoteSha: first });
  assert.equal(git(f.remote, "rev-parse", ref), second);
});

it("a commit that does not descend from the starting commit is rejected before any push", async (t) => {
  const f = await fixture(t);
  await f.commitInRun("two\n");
  git(f.repo, "checkout", "-q", "--orphan", "unrelated");
  git(f.repo, "commit", "-q", "--allow-empty", "-m", "unrelated");
  const unrelated = git(f.repo, "rev-parse", "HEAD");
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: unrelated,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    /does not descend/u,
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

it("a remote that resolves to the source or run repository is refused", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  git(f.source, "remote", "set-url", "origin", f.source);
  await assert.rejects(
    f.publisher.remoteBranchSha({
      branch: "factory/issue-8",
      runRepository: f.runRepository,
    }),
    /run's own repository/u,
  );
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    /run's own repository/u,
  );
  assert.throws(() => git(f.source, "rev-parse", ref));
});

test("the push goes to the remote's pushurl, as a plain git push would, not to its fetch url", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const pushTarget = join(f.root, "push-target.git");
  createScratchRepo(pushTarget, { bare: true });
  git(f.source, "config", "remote.origin.pushurl", pushTarget);

  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });

  assert.equal(git(pushTarget, "rev-parse", ref), head);
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

it("a pushurl that resolves to the source is refused even when the fetch url is elsewhere", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  git(f.source, "config", "remote.origin.pushurl", f.source);
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    /run's own repository/u,
  );
  assert.throws(() => git(f.source, "rev-parse", ref));
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

test("publishDraftPullRequest uses independent storage, rejects an absent branch on update and does not re-push a published head", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const calls: string[] = [];
  const tracker = {
    async findPullRequest() {
      return null;
    },
    async createDraftPullRequest(args: { branch: string }) {
      calls.push(args.branch);
      return { number: 7, url: "u", draft: true };
    },
  };
  const state = {
    startingCommit: f.startingCommit,
    currentHead: head,
    prTitle: "t",
    prBody: "b",
    runRepository: f.runRepository,
  };
  const task = { id: "issue-8" };
  const publication = { git: f.publisher, tracker };

  await assert.rejects(
    publishDraftPullRequest({ publication, task, state, update: true }),
    /no remote branch/u,
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));

  const published = await publishDraftPullRequest({ publication, task, state });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(published!.pullRequest!.number, 7);

  // Partial-push retry: the remote already holds the head, so nothing is pushed again and the PR is reused.
  const retried = await publishDraftPullRequest({
    publication,
    task,
    state: {
      ...state,
      publication: { ...published, commit: f.startingCommit },
    },
  });
  assert.equal(retried!.commit, head);
  assert.equal(retried!.pullRequest!.number, 7);
  assert.deepEqual(calls, ["factory/issue-8"]);
});

test("a first publication pushes over the reserved branch and opens the draft pull request", async (t) => {
  const f = await fixture(t);
  git(f.source, "update-ref", "refs/remotes/origin/main", f.startingCommit);
  assert.deepEqual(
    await f.publisher.reserveBranch({
      branch: "factory/issue-8",
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    { outcome: "reserved" },
  );
  assert.equal(git(f.remote, "rev-parse", ref), f.startingCommit);
  const head = await f.commitInRun("two\n");
  const calls: Call[] = [];
  const published = await publishDraftPullRequest({
    publication: { git: f.publisher, tracker: fakeTracker(calls) },
    ...reviewable(head, {
      startingCommit: f.startingCommit,
      state: { runRepository: f.runRepository },
    }),
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(published?.pullRequest?.number, 7);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "create").map(([, sent]) => sent.branch),
    ["factory/issue-8"],
  );
});
