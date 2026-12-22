import { publicationIntent } from "./recovery-classification.ts";
import { executionRun, TASK_ID } from "./execution-run.ts";
import { isSourceAssociation } from "./activity.ts";
import type { ActivityTarget } from "./activity.ts";
import { issueTaskId } from "./issue-task.ts";
import { publicationBranch } from "./publication.ts";
import { REPORT_MARKER_PREFIX } from "./report.ts";
import { REFUSAL_MARKER_PREFIX } from "./request-refusal.ts";
import { readRunOutcome, retryEligibilityOf } from "./run-outcome-read.ts";
import type { OutcomeRefusal, RetryBasis } from "./run-outcome-read.ts";
import type {
  RecordedEvent,
  RecoveryState,
} from "./recovery-classification.ts";
import type { ExecutionRecord } from "./execution-run.ts";
import type { ChecksFailedKind, FaultKind, ReasonKind } from "./reason-kind.ts";
import {
  checkFactsBasis,
  setupOnStartingCommit,
} from "./checks-failed-kind.ts";
import type { CheckFacts } from "./checks-failed-kind.ts";

/** Why a retry is refused; the CLI prints the code and the Actions summary records it. The run outcome decides some
 * (`OutcomeRefusal`); retry's own checks decide the rest. */
export type RetryRefusalCode =
  | OutcomeRefusal
  | "cleanup-unconfirmed"
  | "unavailable-record"
  | "cap-reached"
  | "no-new-input";

export type { RetryBasis };

export interface Refusal {
  refusal: RetryRefusalCode;
  message: string;
}

/** A refusal, or the basis an eligible retry names. */
export type RetryDecision =
  | (Refusal & { basis?: undefined })
  | {
      basis: RetryBasis;
      /** The association the trusted request and the saved identity both name, for a record that lacks one. */
      recoveredAssociation?: SourceIssue;
      refusal?: undefined;
      message?: undefined;
    };

export interface SourceIssue {
  repo: string;
  issue: number;
}

/** The request the coordinator itself resolved: the issue, its repository, and the checkout that repository was read
 * from, as a real path. Nothing in a saved record supplies any of it. */
export interface TrustedRequest extends SourceIssue {
  sourcePath: string;
}

/** The refusal for a record without a source association whose identity the request cannot corroborate. */
export const UNVERIFIED_IDENTITY =
  "The saved record's source issue identity could not be verified against this request";

/** The fields of a saved run record that a retry decision reads. The record is unvalidated JSON. `status` is the saved
 * field: an end status, `running` while the run is live, `published`, or a legacy `triage` or `readiness-complete`.
 * `history` is the check facts' one, which also carries the entry status recovery does not read. */
export interface RetryCandidate
  extends Omit<RecoveryState, "history">, ExecutionRecord, CheckFacts {
  status?: string;
  events?: RecordedEvent[];
  taskId?: string;
  runRepository?: {
    status?: string;
    currentHead?: string;
    taskRef?: string;
    sourcePath?: string;
  };
  /** Written by `activity.accept` (`activity.ts`) at the first turn: the target, or `null` for a review with none. A
   * record that failed before the first turn has none. */
  activityTarget?: ActivityTarget | null;
  request?: { comments?: unknown };
  reasonKind?: ReasonKind | ChecksFailedKind | FaultKind;
  runNumber?: number;
}

/** The current task a retry compares the saved request with. */
export interface RetryTask {
  input?: { head?: string; comments?: unknown };
}

// What new input each retry basis needs, in a table that names every basis. `comment`: an issue comment that differs
// from the saved request's. `comment-or-tip`: a comment or a moved `main` tip. `none`: no new input.
export const NEW_INPUT: Readonly<
  Record<RetryBasis, "none" | "comment" | "comment-or-tip">
> = {
  question: "comment",
  blocked: "comment",
  "correction-budget-spent": "comment",
  "unknown-failures": "comment",
  "pre-existing": "comment-or-tip",
  setup: "none",
  "invalid-pr-text": "none",
  "invalid-pr-title": "none",
  failed: "none",
};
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
  readonly stopCode = "refusal";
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
      (body) =>
        typeof body === "string" &&
        !body.includes(REPORT_MARKER_PREFIX) &&
        !body.includes(REFUSAL_MARKER_PREFIX),
    );
  return (
    JSON.stringify(filtered(saved).sort()) !==
    JSON.stringify(filtered(current).sort())
  );
}

// A record without a source association is recoverable only for a setup failure on the starting commit. The saved task
// id names the issue; the saved run repository's `sourcePath` names the repository, because the trusted request
// resolved its repository from that same checkout. Writers of the fields read here: `sourcePath` and `taskRef` are
// recorded by `initializeRunRepository` (`run-repository.ts`; `taskRef` is `refs/heads/${options.branch}` from
// `run-execution.ts`) through `recordRunRepository` (`phase-execution.ts`), and `activityTarget` by `accept`
// (`activity.ts`). `setup-failure-fixture.ts` saves a record through those writers. The task id folds case and punctuation, so it cannot name a repository alone.
// A saved activity target must not differ. Filenames, titles and free text prove nothing.
function identityCorroborated(state: RetryCandidate, trusted: TrustedRequest) {
  const expected = issueTaskId(
    trusted.repo.replaceAll("/", "-"),
    trusted.issue,
  );
  const target = state.activityTarget;
  return (
    state.taskId === expected &&
    typeof state.runRepository?.sourcePath === "string" &&
    state.runRepository.sourcePath === trusted.sourcePath &&
    state.runRepository?.taskRef ===
      `refs/heads/${publicationBranch(expected)}` &&
    (target === undefined ||
      target === null ||
      (target.repo === trusted.repo && target.number === trusted.issue))
  );
}

// An association-less record recovers only by setup basis, which the existing basis rules below still decide.
function recoverableSetup(state: RetryCandidate) {
  const eligibility = retryEligibilityOf(readRunOutcome(state));
  const basis =
    eligibility.retry === "eligible"
      ? eligibility.basis
      : eligibility.retry === "from-check-facts"
        ? checkFactsBasis(state)
        : null;
  return basis === "setup" && setupOnStartingCommit(state);
}

// An abandoned record is judged by its saved outcome like any other, and so is one a source-git guard stopped
// (`sourceGitDiff`): a retry starts a new run repository and leaves the old one untouched.
export function retryProblem(
  state: RetryCandidate,
  { task, trusted }: { task?: RetryTask; trusted?: TrustedRequest } = {},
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
      "Execution termination is unconfirmed",
    );
  let recoveredAssociation: SourceIssue | undefined;
  if (
    trusted &&
    state?.kind !== "explore" &&
    state?.sourceAssociation == null &&
    state?.runRepository?.status === "initialized" &&
    recoverableSetup(state)
  ) {
    if (!identityCorroborated(state, trusted))
      return refusal("unavailable-record", UNVERIFIED_IDENTITY);
    recoveredAssociation = { repo: trusted.repo, issue: trusted.issue };
  }
  if (
    state?.kind === "explore" ||
    (!recoveredAssociation && !isSourceAssociation(state?.sourceAssociation)) ||
    state?.runRepository?.status !== "initialized"
  )
    return refusal(
      "unavailable-record",
      "Retry requires an initialized engine record with a saved source association",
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
      "Retry requires valid saved events and history",
    );
  if (
    !TASK_ID.test(state?.taskId ?? "") ||
    !UUID.test(executionRun(state, state.taskId).runId ?? "")
  )
    return refusal("unavailable-record", "Retry requires a valid saved run id");
  if (
    publicationIntent(state) ||
    state?.publication ||
    state?.pullRequestReview ||
    state?.history?.some((item) => item.phase === "review")
  )
    return refusal(
      "not-retryable",
      "The saved record has source changes or publication activity",
    );
  // A blocked run retries exactly like a question; the basis keeps the kind so the retry names it. Invalid PR text from
  // the implementation is a model mistake a rerun can fix. A reviewer's is a `failed` end that reached review, refused
  // above, as is an unreadable review.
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
      `Saved status ${state?.status ?? "unknown"} is not retryable`,
    );
  if ((state.runNumber ?? 1) >= 3)
    return refusal("cap-reached", "A task is limited to 3 total runs");
  const input = NEW_INPUT[basis];
  if (input !== "none") {
    const changed = commentsChanged(state, task);
    if (
      changed === null ||
      (!changed &&
        (input === "comment" || task?.input?.head === state.startingCommit))
    )
      return refusal(
        "no-new-input",
        "No new input to act on; post a comment on the issue, then reapply the label",
      );
  }
  return { basis, ...(recoveredAssociation ? { recoveredAssociation } : {}) };
}
