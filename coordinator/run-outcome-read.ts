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
import { isStopCode } from "./stop-code.ts";
import type { StopCode } from "./stop-code.ts";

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
  | { status: "failed"; faultKind?: FaultKind; stopCode?: StopCode }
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
  "invalid-pr-title": true,
  "unresolved-findings": true,
};
/** Every reason kind a `needs-human` end carries, from the table above. */
export const REASON_KIND_LIST = Object.keys(
  REASON_KINDS,
) as readonly ReasonKind[];
// What a saved `needs-human` record may name: a reason kind, or the fault it named before faults ended `failed`.
const SAVED_NEEDS_HUMAN_KINDS: Readonly<
  Record<ReasonKind | SavedNeedsHumanFault, true>
> = { ...REASON_KINDS, "invalid-result": true };
const FAULT_KINDS: Readonly<Record<FaultKind, true>> = {
  "invalid-result": true,
  "invalid-pr-text": true,
};

/** Every fault kind a `failed` end can name. */
export const FAULT_KIND_LIST = Object.keys(FAULT_KINDS) as readonly FaultKind[];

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
      return {
        status,
        ...(isMember(FAULT_KINDS, reasonKind) ? { faultKind: reasonKind } : {}),
        ...(isStopCode(savedField(record, "stopCode"))
          ? { stopCode: savedField(record, "stopCode") as StopCode }
          : {}),
      };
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

/** Why a run stopped, as the run record names it (GLOSSARY.md "Stop category"). `completed` is a success handoff or a
 * normally ended Explore. */
export type StopCategory =
  | "completed"
  | "human-question"
  | "factory-fault"
  | "check-failure"
  | "infra-auth"
  | "timeout"
  | "refusal";

/** Every stop category, in the order the record documents them. */
export const STOP_CATEGORIES: readonly StopCategory[] = [
  "completed",
  "human-question",
  "factory-fault",
  "check-failure",
  "infra-auth",
  "timeout",
  "refusal",
];

/** The stop category of a stop code. */
export const STOP_CODE_CATEGORY: Readonly<Record<StopCode, StopCategory>> = {
  refusal: "refusal",
  "infra-auth": "infra-auth",
  timeout: "timeout",
  fault: "factory-fault",
};

// Each needs-human kind: a human decision, or a fault of the factory, or a spent correction budget (a check failure).
const NEEDS_HUMAN_CATEGORY: Readonly<
  Record<ReasonKind | SavedNeedsHumanFault | BeforeReasonKinds, StopCategory>
> = {
  question: "human-question",
  blocked: "human-question",
  "unresolved-findings": "human-question",
  "before-reason-kinds": "human-question",
  "correction-exhausted": "check-failure",
  "invalid-pr-text": "factory-fault",
  "invalid-pr-title": "factory-fault",
  "invalid-result": "factory-fault",
};

/** The stop category of an outcome, from its status and reason kind (and, for a `failed` end from a thrown error, the
 * closed stop code it was thrown with). An unreadable review is a fault of the factory, never a clean review. A record
 * the code cannot read, or one that has not ended, reads as a fault. */
export function stopCategoryOf(outcome: RunOutcome): StopCategory {
  switch (outcome.status) {
    case "human-review":
      return outcome.unreadableReview ? "factory-fault" : "completed";
    case "needs-human":
      return NEEDS_HUMAN_CATEGORY[outcome.reasonKind];
    case "checks-failed":
      return "check-failure";
    case "failed":
      // The stop code of the thrown error outranks the fault kind: a deadline that hit an invalid result stays a timeout.
      return outcome.stopCode
        ? STOP_CODE_CATEGORY[outcome.stopCode]
        : "factory-fault";
    case "legacy":
      return "completed";
    case "running":
    case "published":
    case "unrecognized":
      return "factory-fault";
  }
}

/** The stop category of a run that left no readable record, from its exit code (coordinator/README.md "Exit codes"). */
export function stopCategoryOfExitCode(exitCode: number): StopCategory {
  switch (exitCode) {
    case 0:
      return "completed";
    case 2:
      return "check-failure";
    case 3:
      return "human-question";
    case 4:
      return "refusal";
    default:
      return "factory-fault";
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
  | "invalid-pr-title"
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
  "invalid-pr-title": { retry: "eligible", basis: "invalid-pr-title" },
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
