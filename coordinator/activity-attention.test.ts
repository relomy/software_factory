// An issue's activity needs attention when the operator has to act on its saved end, or its publication stopped.
import assert from "node:assert/strict";
import test from "node:test";
import { issueNeedsAttention } from "./activity.ts";
import { SAVED_AND_UNRECOGNIZED_STATUSES } from "./saved-status-fixture.ts";

// Every status a saved record can hold, plus one this code does not know and a record with none.
const SAVED_STATUSES = [...SAVED_AND_UNRECOGNIZED_STATUSES, undefined];

test("a managed issue needs attention for exactly the ends the operator must act on", () => {
  const attention = SAVED_STATUSES.filter((status) =>
    issueNeedsAttention({ status, activity: { managesAttention: true } }),
  );
  assert.deepEqual(attention, ["needs-human", "checks-failed", "failed"]);
});

test("an issue whose activity does not manage attention never needs it for its end", () => {
  for (const status of SAVED_STATUSES) {
    assert.equal(issueNeedsAttention({ status, activity: null }), false);
    assert.equal(
      issueNeedsAttention({ status, activity: { managesAttention: "yes" } }),
      false,
    );
  }
});

test("a stopped publication needs attention whatever the saved end", () => {
  for (const status of SAVED_STATUSES)
    assert.equal(
      issueNeedsAttention({ status, publicationNeedsAttention: true }),
      true,
    );
  assert.equal(issueNeedsAttention(null), false);
});

test("a review needs attention when it ends failed, needs-human or checks-failed", () => {
  const review = (status: string, publicationNeedsAttention = false) =>
    issueNeedsAttention({
      status,
      publicationNeedsAttention,
      activity: { managesAttention: true },
      activityTarget: { repo: "o/r", number: 99, kind: "pull-request" },
    });
  assert.equal(review("failed"), true);
  assert.equal(review("needs-human"), true);
  assert.equal(review("checks-failed"), true);
  assert.equal(review("human-review"), false);
  assert.equal(review("human-review", true), false);
});

test("an accepted Explore needs attention for every end but a normal one with its report published", () => {
  const explore = (terminationReason: string | null, status = "published") =>
    issueNeedsAttention({
      kind: "explore",
      terminationReason,
      publication: { status },
    });
  assert.equal(explore("normal"), false);
  assert.equal(explore(null), false);
  for (const reason of ["deadline", "interrupted", "execution-failure"])
    assert.equal(explore(reason), true, reason);
  // A report that never reached the issue is a stop even when the investigation ended normally.
  for (const status of ["publishing", "failed", "not-published"])
    assert.equal(explore("normal", status), true, status);
});
