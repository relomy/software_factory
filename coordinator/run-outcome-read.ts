// The read side of a saved run record: what its end means. A record is read once into a closed run outcome, which
// answers the exit code and the three facts the readers ask about an end. Classification only: every reader keeps its
// own wording. It also decides the status-and-kind part of retry eligibility. The write side (`finish`) is `run-outcome.ts`.
import type {
  ChecksFailedKind,
  FaultKind,
  HumanStop,
  ReasonKind,
  SavedNeedsHumanFault,
} from "./reason-kind.ts";
import { CHECKS_FAILED_KIND_BASIS } from "./checks-failed-kind.ts";
import type { CheckFactsBasis, NewInputBasis } from "./checks-failed-kind.ts";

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

export type { ChecksFailedKind, FaultKind };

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
      reasonKind: ReasonKind | SavedNeedsHumanFault | BeforeReasonKinds;
    }
  | {
      status: "checks-failed";
      reasonKind: ChecksFailedKind | BeforeReasonKinds | UnrecognizedKind;
    }
  | { status: "failed"; faultKind?: FaultKind }
  | { status: "legacy"; was: "triage" | "readiness-complete" }
  | { status: "unrecognized"; raw: unknown };

// Each table names every member of its type, so a new status or kind fails typecheck here until it is read.
const IS_SAVED_STATUS: Readonly<Record<SavedStatus, true>> = {
  running: true,
  published: true,
  "human-review": true,
  "needs-human": true,
  "checks-failed": true,
  failed: true,
  triage: true,
  "readiness-complete": true,
};
/** Every status a saved record can hold, in the order the table above names them. */
export const SAVED_STATUSES = Object.keys(
  IS_SAVED_STATUS,
) as readonly SavedStatus[];
const REASON_KINDS: Readonly<Record<ReasonKind, true>> = {
  question: true,
  blocked: true,
  "correction-exhausted": true,
  "invalid-pr-text": true,
  "unresolved-findings": true,
};
// What a saved `needs-human` record may name: a reason kind, or the fault it named before faults ended `failed`.
const SAVED_NEEDS_HUMAN_KINDS: Readonly<
  Record<ReasonKind | SavedNeedsHumanFault, true>
> = { ...REASON_KINDS, "invalid-result": true };
const FAULT_KINDS: Readonly<Record<FaultKind, true>> = {
  "invalid-result": true,
  "invalid-pr-text": true,
};

/** Reads a saved record into its run outcome. Never throws: a record that is not an object, or whose status this code
 * does not know, is `unrecognized`. */
export function readRunOutcome(record: unknown): RunOutcome {
  const status = savedField(record, "status");
  if (!isMember(IS_SAVED_STATUS, status))
    return { status: "unrecognized", raw: status };
  const reasonKind = savedField(record, "reasonKind");
  switch (status) {
    case "running":
    case "published":
      return { status };
    case "failed":
      return isMember(FAULT_KINDS, reasonKind)
        ? { status, faultKind: reasonKind }
        : { status };
    case "human-review":
      return {
        status,
        unreadableReview: Boolean(savedField(record, "unreadableReview")),
      };
    case "needs-human":
      return {
        status,
        reasonKind: isMember(SAVED_NEEDS_HUMAN_KINDS, reasonKind)
          ? reasonKind
          : "before-reason-kinds",
      };
    case "checks-failed":
      if (reasonKind === undefined)
        return { status, reasonKind: "before-reason-kinds" };
      return {
        status,
        reasonKind: isMember(CHECKS_FAILED_KIND_BASIS, reasonKind)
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

/** The end ran into a result report the coordinator could not read (`invalid-result`), so no model summary or phase
 * result stands for it. */
export function endedOnInvalidResult(outcome: RunOutcome): boolean {
  return (
    (outcome.status === "failed" && outcome.faultKind === "invalid-result") ||
    (outcome.status === "needs-human" &&
      outcome.reasonKind === "invalid-result")
  );
}

/** What makes an ended run retryable: a human stop, invalid PR text from the implementation, a failed end (a fault of
 * the factory included), pre-existing check failures, setup failing on the starting commit, or a spent correction
 * budget or unattributed check failures (`NewInputBasis`). */
export type RetryBasis =
  | HumanStop
  | "invalid-pr-text"
  | "failed"
  | CheckFactsBasis
  | NewInputBasis;

/** The retry refusals the run outcome decides; retry adds its own refusals that are not about the outcome. */
export type OutcomeRefusal =
  | "running"
  | "human-review"
  | "published"
  | "not-retryable";

/** What an outcome decides about a retry: refused (with the refusal code retry reports), eligible on a basis, or, for a
 * `checks-failed` record saved before reason kinds, eligible only if the last check attempt and the setup facts give a
 * basis (ADR 0009, ADR 0010). Only the status and reason kind decide it; retry keeps its own checks that are not about
 * the outcome, including that setup failed on a head that is still the starting commit. */
export type RetryEligibility =
  | { retry: "refused"; refusal: OutcomeRefusal }
  | { retry: "eligible"; basis: RetryBasis }
  | { retry: "from-check-facts" };

const NOT_RETRYABLE = { retry: "refused", refusal: "not-retryable" } as const;
const NEEDS_HUMAN_RETRY: Readonly<
  Record<
    ReasonKind | SavedNeedsHumanFault | BeforeReasonKinds,
    RetryEligibility
  >
> = {
  question: { retry: "eligible", basis: "question" },
  blocked: { retry: "eligible", basis: "blocked" },
  "invalid-pr-text": { retry: "eligible", basis: "invalid-pr-text" },
  "correction-exhausted": NOT_RETRYABLE,
  // A human acts on the findings; a plain retry would only review again.
  "unresolved-findings": NOT_RETRYABLE,
  // Saved before faults ended `failed`: retried without new input, on the basis a `failed` end has.
  "invalid-result": { retry: "eligible", basis: "failed" },
  "before-reason-kinds": NOT_RETRYABLE,
};

// A checks-failed kind is retried on the basis it names (`CHECKS_FAILED_KIND_BASIS`). One this code does not know is
// never retried.
function checksFailedRetry(
  kind: ChecksFailedKind | BeforeReasonKinds | UnrecognizedKind,
): RetryEligibility {
  if (kind === "before-reason-kinds") return { retry: "from-check-facts" };
  if (kind === "unrecognized") return NOT_RETRYABLE;
  return { retry: "eligible", basis: CHECKS_FAILED_KIND_BASIS[kind] };
}

export function retryEligibilityOf(outcome: RunOutcome): RetryEligibility {
  switch (outcome.status) {
    case "running":
    case "human-review":
    case "published":
      return { retry: "refused", refusal: outcome.status };
    case "needs-human":
      return NEEDS_HUMAN_RETRY[outcome.reasonKind];
    case "checks-failed":
      return checksFailedRetry(outcome.reasonKind);
    case "failed":
      return { retry: "eligible", basis: "failed" };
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
  table: Readonly<Record<Key, unknown>>,
  value: unknown,
): value is Key {
  return typeof value === "string" && Object.hasOwn(table, value);
}
