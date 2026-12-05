// The read side of a saved run record: what its end means. A record is read once into a closed run outcome, which
// answers the exit code and the three facts the readers ask about an end. Classification only: every reader keeps its
// own wording. It also decides the status-and-kind part of retry eligibility. The write side (`finish`) is `run-outcome.ts`.
import type { ChecksFailedKind, HumanStop, ReasonKind } from "./reason-kind.ts";

/** Every status an ended run saves (the saved field stays `status`), defined in GLOSSARY.md under "End statuses".
 * `triage` and `readiness-complete` are legacy: only old readiness records carry them. */
export type EndStatus =
  | "human-review"
  | "needs-human"
  | "checks-failed"
  | "failed"
  | "triage"
  | "readiness-complete";

/** Every status a saved record can hold: an End status, or a run that has not ended (`running`) or was published. */
export type SavedStatus = EndStatus | "running" | "published";

export type { ChecksFailedKind };

/** A record saved before its status carried a reason kind, or a `needs-human` one whose kind this code does not know. */
type BeforeReasonKinds = "before-reason-kinds";

/** A `checks-failed` record whose saved kind this code does not know. Unlike one saved before kinds, which has no kind
 * and keeps its derived retry basis, it is never retried by guess. */
type UnrecognizedKind = "unrecognized";

/** A run outcome: the status a saved record holds, and the facts about it that change what its end means. An
 * unreadable review is read from the status together with the saved `unreadableReview` record. */
export type RunOutcome =
  | { status: "running" }
  | { status: "published" }
  | { status: "human-review"; unreadableReview: boolean }
  | {
      status: "needs-human";
      reasonKind: Exclude<ReasonKind, "invalid-result"> | BeforeReasonKinds;
    }
  | {
      status: "needs-human";
      reasonKind: "invalid-result";
      unreadableReview: boolean;
    }
  | {
      status: "checks-failed";
      reasonKind: ChecksFailedKind | BeforeReasonKinds | UnrecognizedKind;
    }
  | { status: "failed" }
  | { status: "legacy"; was: "triage" | "readiness-complete" }
  | { status: "unrecognized"; raw: unknown };

// Each table names every member of its type, so a new status or kind fails typecheck here until it is read.
const SAVED_STATUSES: Readonly<Record<SavedStatus, true>> = {
  running: true,
  published: true,
  "human-review": true,
  "needs-human": true,
  "checks-failed": true,
  failed: true,
  triage: true,
  "readiness-complete": true,
};
const REASON_KINDS: Readonly<Record<ReasonKind, true>> = {
  question: true,
  blocked: true,
  "correction-exhausted": true,
  "invalid-pr-text": true,
  "invalid-result": true,
};
const CHECKS_FAILED_KINDS: Readonly<Record<ChecksFailedKind, true>> = {
  "pre-existing": true,
  "unknown-failures": true,
  "correction-budget-spent": true,
  "setup-on-starting-commit": true,
};

/** Reads a saved record into its run outcome. Never throws: a record that is not an object, or whose status this code
 * does not know, is `unrecognized`. */
export function readRunOutcome(record: unknown): RunOutcome {
  const status = savedField(record, "status");
  if (!isMember(SAVED_STATUSES, status))
    return { status: "unrecognized", raw: status };
  const reasonKind = savedField(record, "reasonKind");
  const unreadableReview = Boolean(savedField(record, "unreadableReview"));
  switch (status) {
    case "running":
    case "published":
    case "failed":
      return { status };
    case "human-review":
      return { status, unreadableReview };
    case "needs-human":
      if (!isMember(REASON_KINDS, reasonKind))
        return { status, reasonKind: "before-reason-kinds" };
      if (reasonKind === "invalid-result")
        return { status, reasonKind, unreadableReview };
      return { status, reasonKind };
    case "checks-failed":
      if (reasonKind === undefined)
        return { status, reasonKind: "before-reason-kinds" };
      return {
        status,
        reasonKind: isMember(CHECKS_FAILED_KINDS, reasonKind)
          ? reasonKind
          : "unrecognized",
      };
    case "triage":
    case "readiness-complete":
      return { status: "legacy", was: status };
  }
}

/** The CLI exit code for an outcome; coordinator/README.md documents it. A refused Review request (exit 4) has no
 * saved record, so it is not an outcome. */
export function exitCodeOf(outcome: RunOutcome): number {
  switch (outcome.status) {
    case "failed":
      return 1;
    case "checks-failed":
      return 2;
    case "needs-human":
      return 3;
    case "human-review":
    case "legacy":
    case "running":
    case "published":
    case "unrecognized":
      return 0;
  }
}

/** The three facts the readers ask about an end. `failed`: the end was unsuccessful (the span error code).
 * `needsOperatorAction`: the operator has to act. `awaitsHuman`: a human is next, the success handoff included. */
export function outcomeFacts(outcome: RunOutcome): {
  failed: boolean;
  needsOperatorAction: boolean;
  awaitsHuman: boolean;
} {
  switch (outcome.status) {
    case "failed":
    case "checks-failed":
      return { failed: true, needsOperatorAction: true, awaitsHuman: false };
    case "needs-human":
      return { failed: false, needsOperatorAction: true, awaitsHuman: true };
    case "human-review":
      return { failed: false, needsOperatorAction: false, awaitsHuman: true };
    case "legacy":
    case "running":
    case "published":
    case "unrecognized":
      return { failed: false, needsOperatorAction: false, awaitsHuman: false };
  }
}

/** What an outcome decides about a retry: refused (with the refusal code retry reports), eligible on a basis, or, for a
 * `checks-failed` record saved before reason kinds, eligible only if the last check attempt and the setup facts give a
 * basis (ADR 0009, ADR 0010). Only the status and reason kind decide it; retry keeps its own checks that are not about
 * the outcome, including that setup failed on a head that is still the starting commit. */
export type RetryEligibility =
  | {
      retry: "refused";
      refusal: "running" | "human-review" | "published" | "not-retryable";
    }
  | {
      retry: "eligible";
      basis: HumanStop | "invalid-pr-text" | "pre-existing" | "setup";
    }
  | { retry: "from-check-facts" };

const NOT_RETRYABLE = { retry: "refused", refusal: "not-retryable" } as const;
// A reviewer's invalid PR text is also a basis here; retry refuses it for reaching review.
const NEEDS_HUMAN_RETRY: Readonly<
  Record<ReasonKind | BeforeReasonKinds, RetryEligibility>
> = {
  question: { retry: "eligible", basis: "question" },
  blocked: { retry: "eligible", basis: "blocked" },
  "invalid-pr-text": { retry: "eligible", basis: "invalid-pr-text" },
  "correction-exhausted": NOT_RETRYABLE,
  "invalid-result": NOT_RETRYABLE,
  "before-reason-kinds": NOT_RETRYABLE,
};

// A checks-failed kind that names no retryable cause, or one this code does not know, is never retried.
const CHECKS_FAILED_RETRY: Readonly<
  Record<
    ChecksFailedKind | BeforeReasonKinds | UnrecognizedKind,
    RetryEligibility
  >
> = {
  "pre-existing": { retry: "eligible", basis: "pre-existing" },
  "setup-on-starting-commit": { retry: "eligible", basis: "setup" },
  "unknown-failures": NOT_RETRYABLE,
  "correction-budget-spent": NOT_RETRYABLE,
  unrecognized: NOT_RETRYABLE,
  "before-reason-kinds": { retry: "from-check-facts" },
};

export function retryEligibilityOf(outcome: RunOutcome): RetryEligibility {
  switch (outcome.status) {
    case "running":
    case "human-review":
    case "published":
      return { retry: "refused", refusal: outcome.status };
    case "needs-human":
      return NEEDS_HUMAN_RETRY[outcome.reasonKind];
    case "checks-failed":
      return CHECKS_FAILED_RETRY[outcome.reasonKind];
    case "failed":
    case "legacy":
    case "unrecognized":
      return NOT_RETRYABLE;
  }
}

// A field of the record itself, never one inherited from `Object.prototype`, and undefined for a record that is not an
// object.
function savedField(record: unknown, field: string): unknown {
  if (typeof record !== "object" || record === null) return undefined;
  return Object.hasOwn(record, field)
    ? (record as Record<string, unknown>)[field]
    : undefined;
}

function isMember<Key extends string>(
  table: Readonly<Record<Key, true>>,
  value: unknown
): value is Key {
  return typeof value === "string" && Object.hasOwn(table, value);
}
