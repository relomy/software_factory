import assert from "node:assert/strict";
import test from "node:test";
import {
  exitCodeOf,
  outcomeFacts,
  readRunOutcome,
  retryEligibilityOf,
  SAVED_STATUSES,
  type EndStatus,
  type RetryEligibility,
} from "./run-outcome-read.ts";
import type { RunEnd } from "./run-outcome.ts";

/** What the readers ask of an outcome: its exit code and the three facts. */
interface Expected {
  exit: number;
  failed: boolean;
  needsOperatorAction: boolean;
  awaitsHuman: boolean;
}

interface Row {
  name: string;
  record: unknown;
  outcome: object;
  expected: Expected;
  retry: RetryEligibility;
}

const NOT_ENDED_OR_SUCCESS: Expected = {
  exit: 0,
  failed: false,
  needsOperatorAction: false,
  awaitsHuman: false,
};
const HUMAN_REVIEW: Expected = {
  exit: 0,
  failed: false,
  needsOperatorAction: false,
  awaitsHuman: true,
};
const FAILED: Expected = {
  exit: 1,
  failed: true,
  needsOperatorAction: true,
  awaitsHuman: false,
};
const CHECKS_FAILED: Expected = {
  exit: 2,
  failed: true,
  needsOperatorAction: true,
  awaitsHuman: false,
};
const NEEDS_HUMAN: Expected = {
  exit: 3,
  failed: false,
  needsOperatorAction: true,
  awaitsHuman: true,
};
const unreadableReview = { error: "Unexpected token", comment: null };
const NOT_RETRYABLE: RetryEligibility = {
  retry: "refused",
  refusal: "not-retryable",
};
// A checks-failed record saved before reason kinds: its basis is derived from the last check attempt and the setup facts.
const FROM_CHECK_FACTS: RetryEligibility = { retry: "from-check-facts" };

// Every run outcome variant, read from a saved record, with what each reader asks of it. The expected values come from
// the glossary's End statuses, the README exit-code table, the three attention lists the readers keep today and ADR
// 0010's retry bases.
const rows: Row[] = [
  {
    name: "human-review",
    record: { status: "human-review" },
    outcome: { status: "human-review", unreadableReview: false },
    expected: HUMAN_REVIEW,
    retry: { retry: "refused", refusal: "human-review" },
  },
  {
    name: "human-review with an unreadable review",
    record: { status: "human-review", unreadableReview },
    outcome: { status: "human-review", unreadableReview: true },
    expected: HUMAN_REVIEW,
    retry: { retry: "refused", refusal: "human-review" },
  },
  {
    name: "failed",
    record: { status: "failed" },
    outcome: { status: "failed" },
    expected: FAILED,
    retry: { retry: "eligible", basis: "failed" },
  },
  ...(
    [
      ["pre-existing", { retry: "eligible", basis: "pre-existing" }],
      ["unknown-failures", { retry: "eligible", basis: "unknown-failures" }],
      [
        "correction-budget-spent",
        { retry: "eligible", basis: "correction-budget-spent" },
      ],
      ["setup-on-starting-commit", { retry: "eligible", basis: "setup" }],
    ] as const
  ).map(([reasonKind, retry]): Row => ({
    name: `checks-failed ${reasonKind}`,
    record: { status: "checks-failed", reasonKind },
    outcome: { status: "checks-failed", reasonKind },
    expected: CHECKS_FAILED,
    retry,
  })),
  {
    name: "checks-failed saved before reason kinds",
    record: { status: "checks-failed" },
    outcome: { status: "checks-failed", reasonKind: "before-reason-kinds" },
    expected: CHECKS_FAILED,
    retry: FROM_CHECK_FACTS,
  },
  {
    name: "checks-failed with an unrecognised reason kind",
    record: { status: "checks-failed", reasonKind: "question" },
    outcome: { status: "checks-failed", reasonKind: "unrecognized" },
    expected: CHECKS_FAILED,
    retry: NOT_RETRYABLE,
  },
  ...(["question", "blocked", "invalid-pr-text"] as const).map(
    (reasonKind): Row => ({
      name: `needs-human ${reasonKind}`,
      record: { status: "needs-human", reasonKind },
      outcome: { status: "needs-human", reasonKind },
      expected: NEEDS_HUMAN,
      retry: { retry: "eligible", basis: reasonKind },
    }),
  ),
  {
    name: "needs-human correction-exhausted",
    record: { status: "needs-human", reasonKind: "correction-exhausted" },
    outcome: { status: "needs-human", reasonKind: "correction-exhausted" },
    expected: NEEDS_HUMAN,
    retry: NOT_RETRYABLE,
  },
  // A factory fault ends `failed` (exit 1), never `needs-human`; the kind names the fault and the retry basis stays
  // `failed`. A `needs-human` record that names `invalid-result` (saved before the fault status) reads as unknown.
  ...(["invalid-result", "invalid-pr-text"] as const).map((faultKind): Row => ({
    name: `failed ${faultKind}`,
    record: { status: "failed", reasonKind: faultKind },
    outcome: { status: "failed", faultKind },
    expected: FAILED,
    retry: { retry: "eligible", basis: "failed" },
  })),
  {
    name: "failed invalid-result with an unreadable review",
    record: {
      status: "failed",
      reasonKind: "invalid-result",
      unreadableReview,
    },
    outcome: { status: "failed", faultKind: "invalid-result" },
    expected: FAILED,
    retry: { retry: "eligible", basis: "failed" },
  },
  {
    name: "failed with a reason kind that is not a fault kind",
    record: { status: "failed", reasonKind: "question" },
    outcome: { status: "failed" },
    expected: FAILED,
    retry: { retry: "eligible", basis: "failed" },
  },
  // Saved before faults ended `failed`: still read as an unusable result, and still retried without new input, on the
  // basis a `failed` end has.
  {
    name: "needs-human invalid-result saved before the fault status",
    record: { status: "needs-human", reasonKind: "invalid-result" },
    outcome: { status: "needs-human", reasonKind: "invalid-result" },
    expected: NEEDS_HUMAN,
    retry: { retry: "eligible", basis: "failed" },
  },
  {
    name: "needs-human saved before reason kinds",
    record: { status: "needs-human" },
    outcome: { status: "needs-human", reasonKind: "before-reason-kinds" },
    expected: NEEDS_HUMAN,
    retry: NOT_RETRYABLE,
  },
  {
    name: "needs-human with an unrecognised reason kind",
    record: { status: "needs-human", reasonKind: "pre-existing" },
    outcome: { status: "needs-human", reasonKind: "before-reason-kinds" },
    expected: NEEDS_HUMAN,
    retry: NOT_RETRYABLE,
  },
  ...(["triage", "readiness-complete"] as const).map((was): Row => ({
    name: `legacy ${was}`,
    record: { status: was },
    outcome: { status: "legacy", was },
    expected: NOT_ENDED_OR_SUCCESS,
    retry: NOT_RETRYABLE,
  })),
  ...(["running", "published"] as const).map((status): Row => ({
    name: status,
    record: { status },
    outcome: { status },
    expected: NOT_ENDED_OR_SUCCESS,
    retry: { retry: "refused", refusal: status },
  })),
  {
    name: "an unrecognised status",
    record: { status: "completed" },
    outcome: { status: "unrecognized", raw: "completed" },
    expected: NOT_ENDED_OR_SUCCESS,
    retry: NOT_RETRYABLE,
  },
  {
    name: "a status inherited from Object.prototype",
    record: { status: "constructor" },
    outcome: { status: "unrecognized", raw: "constructor" },
    expected: NOT_ENDED_OR_SUCCESS,
    retry: NOT_RETRYABLE,
  },
];

for (const { name, record, outcome, expected, retry } of rows) {
  test(`run outcome ${name}: exit ${expected.exit}, failed ${expected.failed}, operator action ${expected.needsOperatorAction}, awaits human ${expected.awaitsHuman}, retry ${Object.values(retry).join(" ")}`, () => {
    const read = readRunOutcome(record);
    assert.deepEqual(read, outcome);
    assert.deepEqual(
      { exit: exitCodeOf(read), ...outcomeFacts(read) },
      expected,
    );
    assert.deepEqual(retryEligibilityOf(read), retry);
  });
}

// A malformed record never throws; with no status this code knows, it is unrecognised, exits 0 and is not retryable.
for (const [name, record] of [
  ["no record", undefined],
  ["null", null],
  ["a string", "needs-human"],
  ["an array", ["needs-human"]],
  ["a record without a status", {}],
  ["a numeric status", { status: 3 }],
  ["an object status", { status: { name: "failed" } }],
] as const) {
  test(`run outcome of ${name} is unrecognised and never throws`, () => {
    const read = readRunOutcome(record);
    assert.equal(read.status, "unrecognized");
    assert.deepEqual(
      { exit: exitCodeOf(read), ...outcomeFacts(read) },
      NOT_ENDED_OR_SUCCESS,
    );
    assert.deepEqual(retryEligibilityOf(read), NOT_RETRYABLE);
  });
}

// The type checks keep every status `finish` writes an End status and keep `running` and `published` out of
// `EndStatus`; the test keeps each listed status recognised.
const finishWritesEndStatuses: RunEnd[0] extends EndStatus ? true : false =
  true;
const endStatusExcludesUnended: [
  Extract<EndStatus, "running" | "published">,
] extends [never]
  ? true
  : false = true;

test("every status a saved record can hold is a recognised run outcome", () => {
  assert.ok(finishWritesEndStatuses && endStatusExcludesUnended);
  for (const status of SAVED_STATUSES)
    assert.notEqual(readRunOutcome({ status }).status, "unrecognized", status);
});
