// The ended-run report's paragraph that explains the end status: a hook bypass, a technical failure, a product
// question, a blocker the model could not resolve, an unusable result, failed checks (with a red main or a failed setup) or a run ready for review. Private
// to `coordinator/report.mjs`.
import { fenceFor, neutralizeMarkers } from "../markers.ts";
import { errorExcerpt } from "../error-output.ts";
import {
  invalidResultLines,
  unreadableReviewLines,
  type UnusableResultState,
} from "./unusable-result.ts";
import { blockerOf, isHumanStop, type ReasonKind } from "../reason-kind.ts";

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
interface StatusExplanationState extends UnusableResultState {
  status?: string;
  reasonKind?: ReasonKind | null;
  reason?: string | null;
  blocker?: string | null;
  implementationReport?: { blocker?: string | null } | null;
  error?: unknown;
  questions?: string[];
  failedStage?: string;
  startingCommit?: string;
  publicationRecovered?: boolean;
  hookBypass?: { detected?: boolean; evidence: string[] } | null;
  setupFailure?: SetupFailure | null;
  baselineChecks?: { findings?: string[] } | null;
  checkAttempts?: {
    attribution?: { check: string; attribution: string }[];
  }[];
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
  model: ModelReport
) {
  if (state.hookBypass?.detected) {
    lines.push(...hookBypassLines(state.hookBypass.evidence));
    // Correction of the bypass can itself stop for a human; the report then also says why it stopped.
    if (state.status === "needs-human" && isHumanStop(state.reasonKind))
      lines.push("", ...needsHumanLines(state.reasonKind, state, model));
  } else if (technical) {
    // The error can carry model output, so it is untrusted: marker-neutralized, bounded after that, and fenced.
    const error = errorExcerpt(
      neutralizeMarkers(String(state.error ?? "no error was recorded"))
    );
    const fence = fenceFor(error);
    lines.push(
      "This was a technical failure, not a product question. The error, as recorded:",
      "",
      fence,
      error,
      fence
    );
  } else if (state.status === "needs-human") {
    // A saved record without a reason kind keeps the question wording.
    lines.push(
      ...needsHumanLines(state.reasonKind ?? "question", state, model)
    );
  } else if (state.status === "checks-failed" && state.setupFailure) {
    lines.push(...setupFailureLines(state.setupFailure));
  } else if (state.status === "checks-failed") {
    // Only a pull request recorded as draft is said to have stayed draft; a ready one (--review-pr) was
    // left as it was, so the report says only that the review was not completed.
    const consequence =
      state.publication?.pullRequest?.draft === true
        ? "The pull request stayed draft."
        : "The review was not completed.";
    lines.push(
      state.failedStage === "final-checks"
        ? `The final checks, run after the independent review, did not pass. ${consequence}`
        : "Implementation checks did not pass."
    );
    lines.push(...mainAlreadyRedLines(state));
  } else if (state.status === "human-review" && state.unreadableReview) {
    lines.push(...unreadableReviewLines(state));
  } else if (state.status === "human-review" && state.publicationRecovered) {
    lines.push(
      "Publication recovered at the retained commit. Request Review on the pull request to continue."
    );
  } else if (state.status === "human-review") {
    lines.push("The run finished and is ready for human review.");
  }
}

// The wording of a `needs-human` end, one case per reason kind. A kind added to `ReasonKind` without a case here is
// a typecheck error at `unmappedReasonKind`, not a fall-through to another kind's wording.
function needsHumanLines(
  kind: ReasonKind,
  state: StatusExplanationState,
  model: ModelReport
): string[] {
  switch (kind) {
    case "question":
      return questionLines(state, model);
    case "blocked":
      return blockedLines(state, model);
    // Not reached for records the coordinator writes: it ends `correction-exhausted` only on a detected bypass, which
    // the hook-bypass branch of `appendStatusExplanation` explains first. The case stays because the switch must cover
    // every `ReasonKind`; a record without that bypass still gets this kind's own wording, never another kind's.
    case "correction-exhausted":
      return hookBypassLines(state.hookBypass?.evidence ?? []);
    case "invalid-pr-text":
      return [
        "The reviewer's commit changed the pull request, but the pull request body it returned was missing or unusable.",
        `Detail: ${state.reason ?? "no detail was recorded"}`,
        "Nothing was published for that commit.",
      ];
    case "invalid-result":
      return invalidResultLines(state);
    default:
      return unmappedReasonKind(kind);
  }
}

// The `never` parameter keeps the switch exhaustive at compile time. A saved record can still hold a kind no producer
// writes (a hand-edited one); it gets neutral wording, never another kind's.
function unmappedReasonKind(_kind: never) {
  return ["This run stopped and needs a human."];
}

function hookBypassLines(evidence: string[]) {
  return [
    "This run stopped on a contract violation: a hook bypass was detected. The repository's own commit hooks reject a commit the model made, so a safety check was skipped and a human must judge the result.",
    "",
    "Hook bypass evidence:",
    ...evidence.map((item) => `- ${item}`),
  ];
}

function questionLines(state: StatusExplanationState, model: ModelReport) {
  const lines = [
    "This run stopped on a product question that needs a human decision.",
  ];
  if (model.edited) lines.push("Edits were made before the run stopped.");
  const blocker = blockerOf(state);
  if (blocker) lines.push("", `Blocker: ${blocker}`);
  if (state.questions?.length)
    lines.push(
      "",
      "Questions:",
      ...state.questions.map((question) => `- ${question}`)
    );
  return lines;
}

// The blocker is the model's own text, so it is marker-neutralized.
function blockedLines(state: StatusExplanationState, model: ModelReport) {
  const blocker = neutralizeMarkers(
    blockerOf(state) ?? "no blocker was recorded"
  );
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
    (a) => a.attribution === "pre-existing"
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
