// How a run ends: the terminal state write, the outcome report, and the invocation-local registries behind them.
import { reportRun } from "./report.ts";
import type { PublishedState } from "./activity.ts";
import type { ReportTarget, RunReportState } from "./report.ts";
import { persist } from "./run-persistence.ts";
import { publicationIntent } from "./recovery-classification.ts";
import { checksFailedKind } from "./checks-failed-kind.ts";
import { routeImplementRequest } from "./implement-routing.ts";
import type { StopSignal } from "./run-abort.ts";
import {
  runHandoff,
  type HandoffRun,
  type RunHandoff,
} from "./handoff-tier.ts";
import type { CheckFacts } from "./checks-failed-kind.ts";
import type { ChecksFailedKind, FaultKind, ReasonKind } from "./reason-kind.ts";
import type { HumanStopResult } from "./result-shape.ts";
import type { SetupFailure } from "./sandbox-setup.ts";
import type { StopCode } from "./stop-code.ts";

/** What a new Implement request for an ended run would do: start it again, resume its publication, need a new comment
 * first, or be refused. */
export type NextRequest =
  | "retry"
  | "recover-publication"
  | "comment-first"
  | "refused";

/** The fields an end writes into run state; a `needs-human` end names its reason kind (`NeedsHumanDetails`), and so
 * does a `checks-failed` end (`ChecksFailedDetails`). A `failed` end names one only for a fault (`FailedDetails`). */
export interface EndDetails {
  reasonKind?: ReasonKind | ChecksFailedKind | FaultKind;
  // The phase whose output caused an `invalid-pr-text` end; a record saved before this field came from a review.
  reasonPhase?: "implementation" | "review";
  reason?: string;
  questions?: string[];
  blocker?: string | null;
  findings?: string[];
  failedStage?: string;
  error?: string;
  setupFailure?: SetupFailure;
  publicationRecovered?: boolean;
  publicationNeedsAttention?: boolean;
  unreadableReview?: { error: string; comment: unknown };
  /** Why a thrown error ended the run, assigned where it was thrown (`stop-code.ts`). */
  stopCode?: StopCode;
  /** The signal that stopped the run before it finished; only the report reads it. */
  stopSignal?: StopSignal;
}

/** The details of a `needs-human` end, which always names its reason kind. */
export type NeedsHumanDetails = EndDetails & { reasonKind: ReasonKind };

/** The details of a `checks-failed` end, which always names its reason kind. */
export type ChecksFailedDetails = EndDetails & { reasonKind: ChecksFailedKind };

/** The details of a `failed` end that is a fault of the factory (an unusable result or pull request body), which names
 * its fault kind. A `failed` end from a thrown error names none. */
export type FailedDetails = EndDetails & { reasonKind?: FaultKind };

/** The status and details `finish` writes. A `needs-human` or `checks-failed` end without a reason kind is a typecheck
 * error, so it can never fall into a no-kind fallback, which is kept only for records saved before kinds existed. */
export type RunEnd =
  | [status: "needs-human", details: NeedsHumanDetails]
  | [status: "checks-failed", details: ChecksFailedDetails]
  | [status: "failed", details?: FailedDetails]
  | [status: "human-review", details?: EndDetails];

// The `needs-human` end of an implementation or correction that stopped for a human: `blocked` when it could not
// proceed, or a `question` with the questions that need a decision. Either always writes `blocker` (`null` when the
// question gave none), so `blockerOf` never falls back to an earlier phase's blocker for it.
export function humanStop(stop: HumanStopResult): NeedsHumanDetails {
  return stop.result === "blocked"
    ? { reasonKind: "blocked", blocker: stop.blocker }
    : {
        reasonKind: "question",
        questions: stop.questions,
        blocker: stop.blocker ?? null,
      };
}

// The details of a `checks-failed` end with the reason kind its facts give once they are written: the run state, then
// the end's own details over it, as `finish` saves them.
export function checksFailed(
  state: CheckFacts,
  details: EndDetails,
  { budgetSpent = false }: { budgetSpent?: boolean } = {},
): ChecksFailedDetails {
  return {
    ...details,
    reasonKind: checksFailedKind({ ...state, ...details }, { budgetSpent }),
  };
}

function nextRequestOf(state: OutcomeState): NextRequest {
  const decision = routeImplementRequest(state);
  if (decision.route === "retry" || decision.route === "recover-publication")
    return decision.route;
  return decision.code === "no-new-input" ? "comment-first" : "refused";
}

interface OutcomeState {
  stopSignal?: StopSignal;
  nextRequest?: NextRequest;
  status?: string;
  // An existing pull request under review: the run is review-only.
  pullRequestReview?: unknown;
  handoff?: RunHandoff;
  currentPhase?: string;
  startedAt?: string;
  finishedAt?: string;
  failedStage?: string;
  publicationNeedsAttention?: boolean;
  publication?: { pullRequest?: unknown };
  /** Saved with the end: the receiver's automatic review follows, so the report and the labels say so. */
  automaticReviewFollows?: boolean;
  report?: Awaited<ReturnType<typeof reportRun>>;
  reportHistory?: unknown[];
}

interface DiagnosticsState {
  diagnosticsRunIds?: (string | undefined)[];
  events: object[];
}

interface TerminalObservation {
  start?: string;
  end?: string;
  outcome?: string;
}

export function linkDiagnostics(
  state: DiagnosticsState,
  runId: string | undefined,
) {
  state.diagnosticsRunIds ??= [];
  state.diagnosticsRunIds.push(runId);
  state.events.push({
    type: "diagnostics-linked",
    runId,
    at: new Date().toISOString(),
  });
}

// Returns the state it was given, ended in place: the caller keeps its own type of the record.
export async function finish<State extends OutcomeState & HandoffRun>(
  statePath: string,
  state: State,
  ...[status, details = {}]: RunEnd
): Promise<State> {
  state.status = status;
  state.currentPhase = "finished";
  state.finishedAt = new Date().toISOString();
  // Neither outlives its end: a resumed run that ends again was not stopped by the earlier signal.
  delete state.stopSignal;
  delete state.nextRequest;
  Object.assign(state, details);
  // Only an implement run hands its own pull request over; an earlier tier never outlives its end.
  delete state.handoff;
  if (status === "human-review" && !state.pullRequestReview)
    state.handoff = runHandoff(state);
  if (state.failedStage === "publication-recovery-checks")
    state.publicationNeedsAttention = true;
  // Only a clean implement end hands its pull request to the receiver's review; a recovered publication does not.
  const followed = automaticReviews.get(state);
  if (followed) {
    const follows =
      status === "human-review" &&
      !state.pullRequestReview &&
      !(state as { publicationRecovered?: boolean }).publicationRecovered &&
      followed(state);
    if (follows) state.automaticReviewFollows = true;
    else delete state.automaticReviewFollows;
  }
  // The report of a stopped run says what a new request would do, as the request routing decides it from this record.
  if (state.stopSignal) state.nextRequest = nextRequestOf(state);
  await persist(statePath, state);
  terminalObservations.set(state, {
    start: state.startedAt,
    end: state.finishedAt,
    outcome: state.status,
  });
  const report = reportTargets.get(state);
  if (report && (!state.report || reportRecoveries.has(state))) {
    if (state.report && reportRecoveries.has(state)) {
      state.reportHistory ??= [];
      state.reportHistory.push(state.report);
    }
    // Reports are reconciled after supported recovery; failures never change the run outcome.
    state.report = await reportRun({
      report,
      state: state as typeof state & RunReportState,
    });
    if (
      state.report.status === "failed" &&
      state.publication?.pullRequest &&
      publicationIntent(state)
    )
      state.publicationNeedsAttention = true;
    await persist(statePath, state);
  }
  return state;
}

/** Whether the receiver's automatic review follows a run's end; set only for a run that the receiver may review. */
export const automaticReviews = new WeakMap<
  object,
  (state: PublishedState) => boolean
>();
export const reportTargets = new WeakMap<object, ReportTarget>();
export const reportRecoveries = new WeakSet<object>();
// Invocation-local facts only: never reconstruct a root from a recovered record.
export const terminalObservations = new WeakMap<object, TerminalObservation>();
