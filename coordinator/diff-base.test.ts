import assert from "node:assert/strict";
import test from "node:test";
import { diffBaseEnv, diffBaseOfSavedRun } from "./diff-base.ts";

const startingCommit = "1".repeat(40);
const mergeBase = "2".repeat(40);
const notACommitHash = [null, 7, {}, "", "abc123", "G".repeat(40)];

test("an implement run's diff base is its starting commit", () => {
  assert.equal(diffBaseOfSavedRun({ startingCommit }), startingCommit);
  assert.equal(
    diffBaseOfSavedRun({ startingCommit, pullRequestReview: undefined }),
    startingCommit,
  );
  assert.equal(
    diffBaseOfSavedRun({ startingCommit, pullRequestReview: null }),
    startingCommit,
  );
});

test("a review run's diff base is the review comparison base, not the pull request head it starts from", () => {
  assert.equal(
    diffBaseOfSavedRun({ startingCommit, pullRequestReview: { mergeBase } }),
    mergeBase,
  );
});

test("a review run whose comparison base is missing or not a full commit hash has no diff base, never its pull request head", () => {
  assert.equal(
    diffBaseOfSavedRun({ startingCommit, pullRequestReview: {} }),
    undefined,
  );
  for (const value of [undefined, ...notACommitHash])
    assert.equal(
      diffBaseOfSavedRun({
        startingCommit,
        pullRequestReview: { mergeBase: value },
      }),
      undefined,
      String(value),
    );
});

test("a run with neither a starting commit nor a review record has no diff base", () => {
  assert.equal(diffBaseOfSavedRun({}), undefined);
});

test("a saved starting commit that is not a full commit hash is never used and never throws", () => {
  for (const value of notACommitHash)
    assert.equal(diffBaseOfSavedRun({ startingCommit: value }), undefined);
});

test("the diff base reaches a sandbox as FACTORY_DIFF_BASE, and an unknown one leaves it unset", () => {
  assert.deepEqual(diffBaseEnv(mergeBase), { FACTORY_DIFF_BASE: mergeBase });
  assert.deepEqual(diffBaseEnv(undefined), {});
});
