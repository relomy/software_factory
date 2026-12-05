import assert from "node:assert/strict";
import test from "node:test";
import { diffBase } from "./diff-base.ts";

const startingCommit = "1".repeat(40);
const mergeBase = "2".repeat(40);

test("an implement run's diff base is its starting commit", () => {
  assert.equal(diffBase({ startingCommit }), startingCommit);
});

test("a review run's diff base is the review comparison base, not the pull request head it starts from", () => {
  assert.equal(diffBase({ startingCommit, reviewBase: mergeBase }), mergeBase);
});

test("a run with neither a starting commit nor a review comparison base has no diff base", () => {
  assert.equal(diffBase({}), undefined);
  assert.equal(
    diffBase({ startingCommit: undefined, reviewBase: undefined }),
    undefined
  );
});

test("a saved value that is not a full commit hash is never used and never throws", () => {
  for (const value of [null, 7, {}, "", "abc123", "G".repeat(40)])
    assert.equal(diffBase({ startingCommit: value }), undefined);
  assert.equal(
    diffBase({ startingCommit, reviewBase: { mergeBase } }),
    startingCommit
  );
});
