import { CHECKS_FAILED_BASES } from "./checks-failed-kind.ts";
import { COMMIT, RUN_UUID } from "./execution-run.ts";
import type { ReasonKind } from "./reason-kind.ts";
import { readRunOutcome } from "./run-outcome-read.ts";
import type { RunOutcome } from "./run-outcome-read.ts";

/** The run a retried record retried, as `archiveRetryCandidate` saved it. */
export interface RetryOf {
  runId?: unknown;
  status?: string;
  reasonKind?: string | null;
}

interface RetryEvent {
  type?: string;
  basis?: string;
  previousImplementationEdited?: unknown;
}

/** A retried run's record: a retry saves `retryOf` and `runNumber` together. */
export interface RetriedRecord {
  retryOf: RetryOf;
  runNumber: unknown;
  events?: Array<RetryEvent | null>;
  startingCommit?: unknown;
}

/** The facts a retry line names, before `closedRetryFacts` turns each value it does not recognise into `unknown`. */
export interface RetryFacts {
  runId: unknown;
  status: string | undefined;
  reason: string | null | undefined;
  runNumber: unknown;
}

// Whether a retry line names each `needs-human` reason kind; typed by `ReasonKind`, so a new kind fails typecheck here
// until it is decided. A kind it does not name is named `unknown`.
const NAMES_REASON_KIND: Readonly<Record<ReasonKind, boolean>> = {
  question: true,
  blocked: true,
  "correction-exhausted": false,
  "invalid-pr-text": true,
  "invalid-pr-title": true,
  "unresolved-findings": false,
};

// The outcomes whose retry line names the retry basis rather than a saved reason kind: a `checks-failed` run names its
// basis, and a `failed` run names the basis `failed`: a fault kind it may carry is a reason, not a retry basis.
const BASIS_NAMED_STATUSES: ReadonlySet<string> = new Set([
  "checks-failed",
  "failed",
]);

// The reasons a retry line names, by the outcome of the run it retried (see `BASIS_NAMED_STATUSES`). Any other outcome
// is named `unknown`.
const NAMED_REASONS: Partial<
  Record<RunOutcome["status"], ReadonlySet<unknown>>
> = {
  // A `needs-human` record saved with `invalid-result`, before faults ended `failed`, is still named.
  "needs-human": new Set([
    ...Object.keys(NAMES_REASON_KIND).filter(
      (kind) => NAMES_REASON_KIND[kind as ReasonKind],
    ),
    "invalid-result",
  ]),
  "checks-failed": new Set(CHECKS_FAILED_BASES),
  failed: new Set(["failed"]),
};

export function closedRetryFacts({
  runId,
  status,
  reason,
  runNumber,
}: RetryFacts) {
  const ended = readRunOutcome({ status }).status;
  const reasons = NAMED_REASONS[ended];
  return {
    runId:
      typeof runId === "string" && RUN_UUID.test(runId) ? runId : "unknown",
    status: reasons ? ended : "unknown",
    reason: reasons?.has(reason) ? reason : "unknown",
    runNumber: ([2, 3] as unknown[]).includes(runNumber)
      ? runNumber
      : "unknown",
  };
}

export function savedRetryFacts(state: RetriedRecord) {
  const previous = state.retryOf;
  const retryEvent = (Array.isArray(state.events) ? state.events : []).find(
    (event) => event?.type === "retry",
  );
  return {
    runId: previous.runId,
    status: previous.status,
    reason: BASIS_NAMED_STATUSES.has(readRunOutcome(previous).status)
      ? retryEvent?.basis
      : previous.reasonKind,
    runNumber: state.runNumber,
    previousImplementationEdited:
      retryEvent?.previousImplementationEdited === true,
  };
}

export function retryReportLines(
  state: RetriedRecord | { retryOf?: null } | null | undefined,
) {
  if (!state?.retryOf) return [];
  const facts = savedRetryFacts(state);
  const { runId, status, reason, runNumber } = closedRetryFacts(facts);
  const commit =
    typeof state.startingCommit === "string" &&
    COMMIT.test(state.startingCommit)
      ? state.startingCommit
      : "unknown";
  const editNote = facts.previousImplementationEdited
    ? " Its edits were not carried over."
    : "";
  return [
    `Retry of run ${runId} (ended ${status}/${reason})`,
    "",
    `This run started fresh from \`main\` at \`${commit}\`; nothing from the previous run was carried over. Run ${runNumber} of 3. The previous run's record was archived in the factory state directory and its run repository was left untouched; its report above is unchanged.${editNote}`,
    "",
  ];
}
