// The 13 runs the gate held before the `unverified` level, replayed through `assessReview` and `reviewOutcome`
// (#1214): three are released, ten stay held, and the four that pointed at a real defect are among those held.
import assert from "node:assert/strict";
import test from "node:test";
import { assessReview } from "./review-evidence.ts";
import { reviewOutcome } from "./review-gate.ts";
import {
  auditOf,
  REPLAY_RUNS,
  type ReplayRun,
} from "./review-gate-replay-fixtures.ts";
import type { ReviewFinding } from "./review-findings.ts";

const required: ReviewFinding = {
  axis: "spec",
  title: "Phone-width screenshots absent",
  path: "-",
  line: null,
  body: "needs the real host and a browser",
  severity: "required",
  disposition: "unresolved",
  reason: "needs the real host and a browser",
};

const heldOf = (replay: ReplayRun) =>
  reviewOutcome(
    assessReview({
      criteria: replay.criteria,
      findings: replay.unresolvedRequiredFinding ? [required] : [],
      audit: auditOf(replay.couldNotRun),
    }),
  ).held;

for (const replay of REPLAY_RUNS)
  test(`replay ${replay.run} -> ${replay.pullRequest}${replay.defect ? ` (real defect ${replay.defect})` : ""}: ${replay.held ? "held" : "released"}`, () => {
    assert.equal(heldOf(replay), replay.held);
  });

// The count reads what the gate computes, not the fixtures' own `held` field.
test("the replay releases 3 runs and holds 10", () => {
  assert.equal(REPLAY_RUNS.filter((replay) => !heldOf(replay)).length, 3);
  assert.equal(REPLAY_RUNS.filter((replay) => heldOf(replay)).length, 10);
});

test("#1136 with the barrier sandbox and no couldNotRun row still holds", () => {
  const [row] =
    REPLAY_RUNS.find((replay) => replay.run === "#1136")?.criteria ?? [];
  assert.ok(row);
  const review = assessReview({
    criteria: [
      {
        ...row,
        barrier: "sandbox",
        command: "compare with factory_ops 954eb1e",
      },
    ],
    audit: auditOf(),
  });
  assert.equal(review.criteria[0]?.evidence, "partial");
  assert.equal(reviewOutcome(review).held, true);
});
