// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The reviewer's prompt of a PR-head run reads the pull request's own diff and log against its target branch, and an
// empty pull request is reported as nothing to review.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertReviewed,
  environment,
  reviewThroughPrompt,
} from "./pr-review-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("the reviewer's prompt gets the PR's own diff and log while the run still starts at the PR head", () =>
  environment(async (env) => {
    const comments: string[] = [];
    const result = await reviewThroughPrompt(env, { comments });
    assertReviewed(result);
    // Execution identity: the PR head, unchanged, for the starting commit and the publication guards.
    assert.equal(result.context.startingCommit, env.prHead);
    assert.equal(result.context.currentHead, env.prHead);
    assert.equal(result.state.startingCommit, env.prHead);
    assert.equal(result.state.publication.startingCommit, env.prHead);
    assert.equal(result.state.publication.commit, env.prHead);
    // Review comparison base: the branch point, not the head.
    assert.notEqual(result.baseCommit, env.prHead);
    assert.equal(result.baseCommit, env.branchPoint);
    // Real commits in the range: both PR commits, the changed lines, nothing from the base's later commit.
    assert.deepEqual(
      result.log.split("\n").map((line) => line.slice(8)),
      ["pr second commit", "two"],
    );
    assert.match(result.diff, /^\+two$/m);
    assert.match(result.diff, /^\+pr$/m);
    assert.doesNotMatch(result.diff, /later/);
    // The run records the evidence.
    const recorded = result.state.pullRequestReview;
    assert.equal(recorded.targetBranch, "main");
    assert.equal(recorded.targetTip, git(env.work, "rev-parse", "origin/main"));
    assert.equal(recorded.mergeBase, env.branchPoint);
    assert.equal(recorded.head, env.prHead);
    assert.equal(recorded.diffEmpty, false);
    const started = result.state.events.find(
      ({ type }) => type === "pull-request-review-started",
    );
    assert.ok(started);
    assert.equal(started.mergeBase, env.branchPoint);
    assert.equal(started.targetBranch, "main");
    assert.equal(started.head, env.prHead);
    // A real review keeps the normal comment.
    assert.ok(comments[0] !== undefined);
    assert.match(comments[0], /Final review of run `review-pr-7` completed/);
    assert.doesNotMatch(comments[0], /Nothing to review/);
  }));

test("a custom target branch drives the reviewer's diff, not main", () =>
  environment(
    async (env) => {
      const result = await reviewThroughPrompt(env);
      assertReviewed(result);
      assert.equal(result.baseCommit, env.branchPoint);
      assert.notEqual(result.baseCommit, env.main);
      assert.equal(result.state.pullRequestReview.targetBranch, "release/1");
      assert.match(result.diff, /^\+two$/m);
      // A diff against main would also show the release-only file.
      assert.doesNotMatch(result.diff, /target/);
      assert.deepEqual(
        result.log.split("\n").map((line) => line.slice(8)),
        ["pr second commit", "two"],
      );
    },
    { target: "release/1" },
  ));

test("a legitimately empty PR diff is reported as nothing to review, not as a substantive review", () =>
  environment(
    async (env) => {
      const comments: string[] = [];
      const result = await reviewThroughPrompt(env, { comments });
      assertReviewed(result);
      assert.equal(result.baseCommit, env.prHead);
      assert.equal(result.diff, "");
      assert.equal(result.log, "");
      assert.equal(result.state.pullRequestReview.diffEmpty, true);
      assert.equal(result.state.status, "human-review");
      assert.ok(comments[0] !== undefined);
      assert.match(comments[0], /Nothing to review in this PR/);
      assert.match(
        comments[0],
        /The factory's checks for run .* passed on commit/u,
      );
      assert.match(comments[0], new RegExp(env.prHead));
      assert.doesNotMatch(comments[0], /Final review of run/);
      assert.doesNotMatch(comments[0], /completed/);
    },
    { empty: true },
  ));
