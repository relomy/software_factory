import {
  operatorAbandonment,
  publicationIntent,
} from "./recovery-classification.ts";
import { executionRun, TASK_ID } from "./execution-run.ts";
import { isSourceAssociation } from "./activity.ts";
import { REPORT_MARKER_PREFIX } from "./report.mjs";
import { isHumanStop } from "./reason-kind.ts";
import { readRunOutcome, retryEligibilityOf } from "./run-outcome-read.ts";
import type {
  RecordedEvent,
  RecoveryState,
} from "./recovery-classification.ts";
import type { ExecutionRecord } from "./execution-run.ts";
import type { ChecksFailedKind, HumanStop, ReasonKind } from "./reason-kind.ts";
import {
  checkFactsBasis,
  setupOnStartingCommit,
} from "./checks-failed-kind.ts";
import type { CheckFacts } from "./checks-failed-kind.ts";

/** Why a retry is refused; the CLI prints the code and the Actions summary records it. */
export type RetryRefusalCode =
  | "running"
  | "human-review"
  | "published"
  | "cleanup-unconfirmed"
  | "abandoned"
  | "unavailable-record"
  | "not-retryable"
  | "cap-reached"
  | "no-new-input";

/** What makes an ended run retryable: a human stop, an implementation's invalid PR text, pre-existing check failures,
 * or setup failing on the starting commit. */
export type RetryBasis =
  HumanStop | "invalid-pr-text" | "pre-existing" | "setup";

export interface Refusal {
  refusal: RetryRefusalCode;
  message: string;
}

/** A refusal, or the basis an eligible retry names. */
export type RetryDecision =
  | (Refusal & { basis?: undefined })
  | { basis: RetryBasis; refusal?: undefined; message?: undefined };

/** The fields of a saved run record that a retry decision reads. The record is unvalidated JSON. `status` is the saved
 * field: an end status, `running` while the run is live, `published`, or a legacy `triage` or `readiness-complete`. */
export interface RetryCandidate
  extends RecoveryState, ExecutionRecord, CheckFacts {
  status?: string;
  events?: RecordedEvent[];
  taskId?: string;
  runRepository?: { status?: string; currentHead?: string };
  request?: { comments?: unknown };
  history?: Array<{ phase?: string; status?: string }>;
  reasonKind?: ReasonKind | ChecksFailedKind;
  runNumber?: number;
}

/** The current task a retry compares the saved request with. */
export interface RetryTask {
  input?: { head?: string; comments?: unknown };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// The wording of each refusal the run outcome decides before retry's own checks.
const OUTCOME_REFUSALS = {
  running: "A running record cannot be retried",
  "human-review": "A completed run cannot be retried",
  published: "A published run cannot be retried",
} as const;
function refusal(code: RetryRefusalCode, message: string): Refusal {
  return { refusal: code, message };
}

export class RetryRefusal extends Error {
  declare code: RetryRefusalCode;
  constructor({ refusal: code, message }: Refusal) {
    super(message);
    this.code = code;
  }
}

function commentsChanged(state: RetryCandidate, task: RetryTask | undefined) {
  const saved = state.request?.comments;
  const current = task?.input?.comments;
  if (!Array.isArray(saved) || !Array.isArray(current)) return null;
  const filtered = (comments: unknown[]) =>
    comments.filter(
      (body) => typeof body === "string" && !body.includes(REPORT_MARKER_PREFIX)
    );
  return (
    JSON.stringify(filtered(saved).sort()) !==
    JSON.stringify(filtered(current).sort())
  );
}

export function retryProblem(
  state: RetryCandidate,
  { task }: { task?: RetryTask } = {}
): RetryDecision {
  const eligibility = retryEligibilityOf(readRunOutcome(state));
  if (
    eligibility.retry === "refused" &&
    eligibility.refusal !== "not-retryable"
  )
    return refusal(eligibility.refusal, OUTCOME_REFUSALS[eligibility.refusal]);
  if (state?.cleanupError)
    return refusal(
      "cleanup-unconfirmed",
      "Execution termination is unconfirmed"
    );
  if (operatorAbandonment(state))
    return refusal("abandoned", "An abandoned record cannot be retried");
  if (
    state?.kind === "explore" ||
    !isSourceAssociation(state?.sourceAssociation) ||
    state?.runRepository?.status !== "initialized"
  )
    return refusal(
      "unavailable-record",
      "Retry requires an initialized engine record with a saved source association"
    );
  if (!state.request || !Array.isArray(state.request.comments))
    return refusal("unavailable-record", "Retry requires a saved request");
  if (
    !Array.isArray(state.events) ||
    state.events.some((item) => typeof item?.type !== "string") ||
    (state.history !== undefined &&
      (!Array.isArray(state.history) ||
        state.history.some((item) => typeof item?.phase !== "string")))
  )
    return refusal(
      "unavailable-record",
      "Retry requires valid saved events and history"
    );
  if (
    !TASK_ID.test(state?.taskId ?? "") ||
    !UUID.test(executionRun(state, state.taskId).runId ?? "")
  )
    return refusal("unavailable-record", "Retry requires a valid saved run id");
  if (
    state?.sourceGitDiff ||
    publicationIntent(state) ||
    state?.publication ||
    state?.pullRequestReview ||
    state?.history?.some((item) => item.phase === "review")
  )
    return refusal(
      "not-retryable",
      "The saved record has source changes or publication activity"
    );
  // A blocked run retries exactly like a question; the basis keeps the kind so the retry names it. Invalid PR text is
  // a model mistake a rerun can fix. Only the implementation's reaches here: a reviewer's reached review, refused above.
  // A checks-failed record saved before reason kinds derives its basis from its check and setup facts. A saved setup
  // kind is still checked here: setup failed on the starting commit, which the head still is, before any implementation
  // completed.
  let basis: RetryBasis | null =
    eligibility.retry === "eligible" ? eligibility.basis : null;
  if (eligibility.retry === "from-check-facts") basis = checkFactsBasis(state);
  if (basis === "setup" && !setupOnStartingCommit(state)) basis = null;
  if (!basis)
    return refusal(
      "not-retryable",
      `Saved status ${state?.status ?? "unknown"} is not retryable`
    );
  if ((state.runNumber ?? 1) >= 3)
    return refusal("cap-reached", "A task is limited to 3 total runs");
  // Neither a setup failure on the starting commit nor invalid PR text needs new input to retry.
  if (basis !== "setup" && basis !== "invalid-pr-text") {
    const changed = commentsChanged(state, task);
    if (
      changed === null ||
      (isHumanStop(basis) && !changed) ||
      (basis === "pre-existing" &&
        !changed &&
        task?.input?.head === state.startingCommit)
    )
      return refusal(
        "no-new-input",
        "No new input to act on; post a comment on the issue, then reapply the label"
      );
  }
  return { basis };
}
