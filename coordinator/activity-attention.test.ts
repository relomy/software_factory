// An issue's activity needs attention when the operator has to act on its saved end, or its publication stopped.
import assert from "node:assert/strict";
import test from "node:test";
import { issueNeedsAttention } from "./activity.ts";

// Every status a saved record can hold, plus one this code does not know and a record with none.
const SAVED_STATUSES = [
  "running",
  "published",
  "human-review",
  "needs-human",
  "checks-failed",
  "failed",
  "triage",
  "readiness-complete",
  "not-a-status",
  undefined,
];

test("a managed issue needs attention for exactly the ends the operator must act on", () => {
  const attention = SAVED_STATUSES.filter((status) =>
    issueNeedsAttention({ status, activity: { managesAttention: true } })
  );
  assert.deepEqual(attention, ["needs-human", "checks-failed", "failed"]);
});

test("an issue whose activity does not manage attention never needs it for its end", () => {
  for (const status of SAVED_STATUSES) {
    assert.equal(issueNeedsAttention({ status, activity: null }), false);
    assert.equal(
      issueNeedsAttention({ status, activity: { managesAttention: "yes" } }),
      false
    );
  }
});

test("a stopped publication needs attention whatever the saved end", () => {
  for (const status of SAVED_STATUSES)
    assert.equal(
      issueNeedsAttention({ status, publicationNeedsAttention: true }),
      true
    );
  assert.equal(issueNeedsAttention(null), false);
});
