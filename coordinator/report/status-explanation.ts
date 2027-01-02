// The ended-run report's paragraph that explains the end status: a run a signal stopped, a hook bypass, a technical
// failure, a product question, a blocker the model could not resolve, an unusable result, failed checks (with a red
// main or a failed setup) or a run ready for review (with what is left to check). Private to `coordinator/report.ts`.
import { inertItem, inertProse, neutralizeMentions } from "../mentions.ts";
import { STOP_SIGNAL_SENDERS, type StopSignal } from "../run-abort.ts";
import { readReview, type SavedReviewState } from "../saved-review.ts";
import { fenceFor, inertLine, neutralizeMarkers } from "../markers.ts";
import { errorExcerpt } from "../error-output.ts";
import {
  invalidResultLines,
  unreadableReviewLines,
  type UnusableResultState,
} from "./unusable-result.ts";
import {
  checkBeforeMergingParts,
  reviewGateSentence,
  reviewOutcome,
  unresolvedLines,
} from "../review-gate.ts";
import { blockerOf, type FaultKind, type ReasonKind } from "../reason-kind.ts";
import { readRunOutcome } from "../run-outcome-read.ts";
import { isTransientCause, type AutomaticRetry } from "../transient-fault.ts";
import {
  WORKFLOW_FILES_NEED_HUMAN,
  workflowFilesNeedHumanLines,
  type RefusedRun,
} from "../workflow-files-need-human.ts";

/** A setup command that failed in the model sandbox, as the engine recorded it. */
interface SetupFailure {
  command: string;
  exitCode?: number | null;
  timedOut?: boolean;
  output?: string | null;
  commit?: string;
  hint?: string | null;
}

/** The fields of the ended run this paragraph reads. */
interface StatusExplanationState
  extends UnusableResultState, RefusedRun, SavedReviewState {
  status?: string;
  stopSignal?: StopSignal;
  reasonKind?: ReasonKind | FaultKind | null;
  reasonPhase?: string | null;
  reason?: string | null;
  blocker?: string | null;
  implementationReport?: { blocker?: string | null } | null;
  error?: unknown;
  questions?: string[];
  pullRequestReview?: { factoryOwned?: boolean } | null;
  failedStage?: string;
  automaticRetries?: AutomaticRetry[];
  startingCommit?: string;
  publicationRecovered?: boolean;
  hookBypass?: { detected?: boolean; evidence: string[] } | null;
  setupFailure?: SetupFailure | null;
  baselineChecks?: { findings?: string[] } | null;
  unchangedCorrection?: { head: string } | null;
  checkAttempts?: {
    head?: string;
    result?: string;
    attribution?: { check: string; attribution: string }[];
  }[];
  events?: { type?: string }[];
  publication?: {
    pullRequest?: { draft?: boolean } | null;
    commit?: string | null;
    branch?: string | null;
  } | null;
}

/** What the model reported, as far as this paragraph reads it. */
interface ModelReport {
  edited?: boolean;
}

export function appendStatusExplanation(
  lines: string[],
  state: StatusExplanationState,
  technical: boolean,
  model: ModelReport,
) {
  const bypass = state.hookBypass?.detected
    ? hookBypassLines(state.hookBypass.evidence)
    : [];
  const outcome = readRunOutcome(state);
  if (state.stopSignal) {
    lines.push(
      ...stoppedLines(state.stopSignal, outcome.status),
      // The signal ended the run, so the bypass is reported beside it, not as why the run stopped.
      ...(state.hookBypass?.detected
        ? ["", ...hookBypassLines(state.hookBypass.evidence, BYPASS_FOUND)]
        : []),
    );
  } else if (outcome.status === "needs-human") {
    // A detected hook bypass is explained first, then the end's own reason. A saved record without a reason kind keeps
    // its old wording: the hook bypass alone, or else a question. The wording reads the saved kind itself, so a kind
    // this code does not know keeps the neutral wording.
    const kind =
      state.reasonKind ??
      (bypass.length > 0 ? "correction-exhausted" : "question");
    const reason = needsHumanLines(kind, state, model);
    lines.push(
      ...bypass,
      ...(bypass.length > 0 && reason.length > 0 ? [""] : []),
      ...reason,
    );
  } else if (bypass.length > 0) {
    lines.push(...bypass);
  } else if (
    outcome.status === "failed" &&
    state.failedStage === WORKFLOW_FILES_NEED_HUMAN
  ) {
    lines.push(...workflowFilesNeedHumanLines(state));
  } else if (outcome.status === "failed" && outcome.faultKind) {
    lines.push(...faultLines(outcome.faultKind, state));
  } else if (technical) {
    // The error can carry model output, so it is untrusted: marker-neutralized, bounded after that, and fenced.
    const error = errorExcerpt(
      neutralizeMarkers(String(state.error ?? "no error was recorded")),
    );
    const fence = fenceFor(error);
    lines.push(
      "This was a technical failure, not a product question. The error, as recorded:",
      "",
      fence,
      error,
      fence,
    );
  } else if (outcome.status === "checks-failed" && state.setupFailure) {
    lines.push(...setupFailureLines(state.setupFailure));
  } else if (outcome.status === "checks-failed") {
    // Only a pull request recorded as draft is said to have stayed draft; a ready one (--review-pr) was
    // left as it was, so the report says only that the review was not completed.
    const consequence =
      state.publication?.pullRequest?.draft === true
        ? "The pull request stayed draft."
        : "The review was not completed.";
    lines.push(
      state.failedStage === "final-checks"
        ? `The final checks, run after the independent review, did not pass. ${consequence}`
        : "Implementation checks did not pass.",
    );
    lines.push(...mainAlreadyRedLines(state), ...noChangeLines(state));
  } else if (outcome.status === "human-review" && outcome.unreadableReview) {
    lines.push(...unreadableReviewLines(state));
  } else if (outcome.status === "human-review" && state.publicationRecovered) {
    lines.push(
      "Publication recovered at the retained commit. Request Review on the pull request to continue.",
    );
  } else if (outcome.status === "human-review") {
    lines.push(
      "The run finished and is ready for human review.",
      ...checkBeforeMergingList(state),
    );
  }
  // A run a signal stopped did not stop because of its retry.
  const failed = outcome.status === "failed" && !state.stopSignal;
  lines.push(...automaticRetryLines(state, failed));
}

// A run a signal stopped. Who or what sent it is not known, so no one is said to have cancelled the run.
function stoppedLines(signal: StopSignal, status: string) {
  return [
    `The run received ${signal} and stopped before it finished. ${STOP_SIGNAL_SENDERS}`,
    ...(status === "checks-failed"
      ? [
          "",
          "Checks had failed, and the run stopped before it could finish acting on that.",
        ]
      : []),
  ];
}

// Every item the summary counts as "to check before merging": the summary names three, and with no review comment link
// the report holds the rest nowhere else. Each is one line, so no fence or tag in it reaches past it.
function checkBeforeMergingList(state: StatusExplanationState) {
  const { needsAction } = checkBeforeMergingParts(readReview(state));
  return needsAction.length
    ? ["", ...needsAction.map((line) => neutralizeMentions(inertLine(line)))]
    : [];
}

// The wording of a `failed` end that names a fault of the factory: the model's output could not be used, so the factory
// cannot continue and nothing is asked of a human. Each kind's own detail follows the statement.
const FACTORY_FAULT =
  "This run ended as a factory fault, not a question for a human: the factory could not use what the model returned.";

function faultLines(kind: FaultKind, state: StatusExplanationState) {
  const detail =
    kind === "invalid-result"
      ? invalidResultLines(state)
      : invalidPrTextLines(state);
  return [FACTORY_FAULT, "", ...detail];
}

// The wording of an automatic retry, which the run record keeps (ADR 0009): what was retried and, when the run `failed`
// for a reason other than a signal, that the one retry did not help. A cause outside the closed list reads as `unknown`.
function automaticRetryLines(state: StatusExplanationState, failed: boolean) {
  return (state.automaticRetries ?? []).flatMap(({ phase, cause }) => [
    "",
    `A transient fault (${isTransientCause(cause) ? cause : "unknown"}) in the ${phase} phase was retried automatically once, inside this run.${failed ? " The retry did not help, so the run stopped." : ""}`,
  ]);
}

// The wording of a `needs-human` end, one case per reason kind. A kind added to `ReasonKind` without a case here is
// a typecheck error at `neutralNeedsHumanLines`, not a fall-through to another kind's wording.
function needsHumanLines(
  kind: ReasonKind | FaultKind,
  state: StatusExplanationState,
  model: ModelReport,
): string[] {
  switch (kind) {
    case "question":
      return questionLines(state, model);
    case "blocked":
      return blockedLines(state, model);
    // With a detected bypass, the hook-bypass paragraph before this wording is the whole explanation. A record without
    // one (no producer writes it) still says that a human is needed.
    case "correction-exhausted":
      return state.hookBypass?.detected ? [] : [NEEDS_HUMAN];
    case "invalid-pr-text":
      return invalidPrTextLines(state);
    case "invalid-pr-title":
      return [
        "The target repository's commit-msg hook rejected the pull request title the implementation wrote.",
        `Detail: ${neutralizeMentions(state.reason ?? "no detail was recorded")}`,
        "No draft pull request was opened.",
      ];
    case "unresolved-findings":
      return unresolvedFindingsLines(state);
    // Saved before an unusable result ended `failed`: the same wording as the fault it was.
    case "invalid-result":
      return faultLines(kind, state);
    default:
      return neutralNeedsHumanLines(kind);
  }
}

// The neutral wording for a kind the switch does not map. The `never` parameter keeps the switch exhaustive at compile
// time. A saved record can still hold a kind no producer writes (a hand-edited one); it gets this wording, never
// another kind's.
function neutralNeedsHumanLines(_kind: never) {
  return [NEEDS_HUMAN];
}

const NEEDS_HUMAN = "This run stopped and needs a human.";

// Invalid PR text from the implementation (before any draft) or from a reviewer's commit (after the draft), by the phase
// the end saved. A record saved before ends named that phase came from a reviewer's commit, the only producer then.
function invalidPrTextLines(state: StatusExplanationState) {
  const detail = `Detail: ${neutralizeMentions(state.reason ?? "no detail was recorded")}`;
  if (state.reasonPhase === "implementation")
    return [
      "The pull request title or body the implementation returned was missing or unusable.",
      detail,
      "No draft pull request was opened.",
    ];
  return [
    "The reviewer's commit changed the pull request, but the pull request body it returned was missing or unusable.",
    detail,
    "Nothing was published for that commit.",
  ];
}

const BYPASS_STOPPED_RUN =
  "This run stopped on a contract violation: a hook bypass was detected.";
const BYPASS_FOUND = "A hook bypass was also detected.";

function hookBypassLines(evidence: string[], opening = BYPASS_STOPPED_RUN) {
  return [
    `${opening} The repository's own commit hooks reject a commit the model made, so a safety check was skipped and a human must judge the result.`,
    "",
    "Hook bypass evidence:",
    ...evidence.map((item) => inertItem(item)),
  ];
}

// A blocker as the report shows it, for a question and a blocked end alike: the model's own text, so marker- and mention-neutralized.
function shownBlocker(state: StatusExplanationState) {
  const blocker = blockerOf(state);
  return blocker ? inertProse(blocker) : undefined;
}

function questionLines(state: StatusExplanationState, model: ModelReport) {
  const lines = [
    "This run stopped on a product question that needs a human decision.",
  ];
  if (model.edited) lines.push("Edits were made before the run stopped.");
  const blocker = shownBlocker(state);
  if (blocker) lines.push("", `Blocker: ${blocker}`);
  if (state.questions?.length)
    lines.push(
      "",
      "Questions:",
      ...state.questions.map((question) =>
        inertItem(neutralizeMarkers(question)),
      ),
    );
  return lines;
}

// A review that left a required finding unresolved or a criterion unmet: the pull request stayed a draft. The counts
// the run record keeps and each unresolved item follow, so a human can act without opening the pull request.
function unresolvedFindingsLines(state: StatusExplanationState) {
  const review = readReview(state);
  const { gate } = review;
  const outcome = reviewOutcome(review);
  // A pull request the factory does not own is never converted or marked ready, so it is not said to be a draft.
  const owned = state.pullRequestReview?.factoryOwned !== false;
  return [
    owned
      ? "The review left problems unresolved, so the pull request stayed a draft."
      : "The review left problems unresolved, so the factory did not mark the pull request ready.",
    ...(gate ? ["", reviewGateSentence(gate)] : []),
    ...(outcome.held
      ? ["", ...unresolvedLines(review).map((line) => inertProse(line))]
      : []),
  ];
}

function blockedLines(state: StatusExplanationState, model: ModelReport) {
  const blocker = shownBlocker(state) ?? "no blocker was recorded";
  const lines = [
    `This run stopped on a blocker it could not resolve: ${blocker}`,
  ];
  if (model.edited) lines.push("Edits were made before the run stopped.");
  return lines;
}

// Every remaining failure fails on the starting commit too, so the run is blocked by a red main, not by its
// own change. Name-level attribution can hide a new break inside an already-failing check, so it is not
// published or corrected.
function mainAlreadyRedLines(state: StatusExplanationState) {
  const attribution = state.checkAttempts?.at(-1)?.attribution ?? [];
  const preExisting = attribution.filter(
    (a) => a.attribution === "pre-existing",
  );
  if (preExisting.length === 0 || preExisting.length !== attribution.length)
    return [];
  const names = (state.baselineChecks?.findings ?? []).length
    ? state.baselineChecks!.findings!
    : preExisting.map(({ check }) => check);
  return [
    "",
    `Main is already red: ${[...new Set(preExisting.map(({ check }) => check))].join(", ")} fails on the starting commit ${state.startingCommit}, so these failures are not caused by this run.`,
    "",
    "Failing on the starting commit:",
    ...names.map((name) => `- ${name}`),
    "",
    state.publication?.branch
      ? "Fix main, then re-run."
      : "No changes were published. Fix main, then re-run.",
  ];
}

// The correction reported completion without a commit, and the checks failed again on that same commit.
function noChangeLines(state: StatusExplanationState) {
  // Only the run's last attempt, on that same commit, is a rerun that failed: a later head's failure is its own, and
  // so is a failure after the commit once passed.
  const { head } = state.unchangedCorrection ?? {};
  const attempts = state.checkAttempts ?? [];
  if (
    !head ||
    attempts.at(-1)?.head !== head ||
    attempts.some(
      (attempt) => attempt.head === head && attempt.result === "passed",
    )
  )
    return [];
  // A resume runs the checks on the commit again, so only a run that was not resumed can say they ran once more.
  const resumed = state.events?.some((event) => event.type === "resume");
  return [
    "",
    `The checks ran again on ${head.slice(0, 7)} because the correction made no change, and failed again${resumed ? "." : ", so they were not rerun a second time."}`,
  ];
}

function setupFailureLines(failure: SetupFailure) {
  const { command, exitCode, timedOut, output, commit, hint } = failure;
  const intro =
    "The repository's setup did not complete in the model sandbox. The model was not invoked.";
  const outcome = timedOut ? "timed out" : `exit code ${exitCode}`;
  const headline = `Failing setup command: \`${command}\` (${outcome})`;
  if (hint)
    return [
      `${intro}\n\n${headline}\n\n${hint}\n\nNo changes were published. Check dependency access, then retry.`,
    ];
  const baseline = `Main is already red: setup fails on the starting commit ${commit}, so this failure is not caused by this run.`;
  const lines = [intro, "", baseline, "", headline, ""];
  if (output) lines.push("Output (tail):", "", "```", output, "```", "");
  else if (timedOut)
    lines.push("No output was captured before the time limit.", "");
  return [...lines, "No changes were published. Fix main, then re-run."];
}
