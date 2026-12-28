import { readReview, type SavedReviewState } from "./saved-review.ts";
import { inertProse, neutralizeMentions } from "./mentions.ts";
import {
  formatReviewDetails,
  formatReviewSummary,
} from "./run-report-summary.ts";
import { inertLine } from "./markers.ts";
import {
  checkBeforeMergingParts,
  fixedFindingLines,
  reviewOutcome,
  ruledOutFindingLines,
} from "./review-gate.ts";
import {
  NO_SOURCE_ISSUE_NOTICE,
  reviewHadNoSource,
} from "./review-no-source.ts";
import {
  standardsReviewSection,
  type StandardsReviewRecord,
} from "./standards-review-comment.ts";
import { runHandoff, type HandoffRun } from "./handoff-tier.ts";

// The lines are the model's text. One line each, and no `</details>` or `<summary` in them, so they cannot close the
// section early or open another; the standards review's section follows this one.
function foldedSection(title: string, lines: string[]) {
  return [
    "<details>",
    `<summary>${title} (${lines.length})</summary>`,
    "",
    ...lines.map((line) => neutralizeMentions(inertLine(line))),
    "",
    "</details>",
  ].join("\n");
}

const processFlagsSection = (lines: string[]) =>
  foldedSection("Review process flags", lines);

export function buildReviewCommentBody({
  marker,
  state,
  published,
  task,
  unmetNote,
  descriptionNote,
}: {
  marker: string;
  state: HandoffRun &
    SavedReviewState & {
      // The one line about the checks the review's fix commits failed, and what became of them.
      reviewFixChecksNote?: string | null;
      // The implement run's standards review (ADR 0020); absent for a run that had none, such as a pull request review.
      standardsReview?: StandardsReviewRecord | null;
      sourceAssociation?: unknown;
      prEditRequired?: boolean;
      pullRequestReview?: {
        diffEmpty?: boolean;
        factoryOwned?: boolean;
        targetBranch: string;
        mergeBase: string;
        head: string;
      } | null;
    };
  published: { commit: string };
  task: { id: string };
  // The coordinator's own line, above everything the reviewer wrote.
  unmetNote?: string;
  // What became of the description the review corrected (ADR 0019): the coordinator's own line, set by `completeReview`.
  descriptionNote?: string;
}) {
  const review = [];
  const saved = readReview(state);
  if (saved.summary) review.push(formatReviewSummary(saved.summary));
  if (saved.details) review.push(formatReviewDetails(saved.details));
  // The coordinator writes "Check before merging" from the structured result, so the list is complete by construction.
  if (saved.saved) {
    const { held, unmetCriteria } = reviewOutcome(saved);
    // Only a record saved before #1292 has criteria.
    const left = unmetCriteria.length
      ? "The review left a required finding unresolved or a criterion unmet."
      : "The review left a required finding unresolved.";
    // A pull request the factory does not own is never converted or marked ready, so it is not said to be a draft.
    const owned = state.pullRequestReview?.factoryOwned !== false;
    const { needsAction, processFlags, emptyLine } =
      checkBeforeMergingParts(saved);
    review.push(
      [
        "**Check before merging:**",
        ...(held
          ? [
              owned
                ? `The pull request stays a draft: ${left.replace("The", "the")}`
                : `${left} The factory does not own this pull request, so it left its draft state as it was.`,
            ]
          : []),
        ...(needsAction.length ? needsAction : [emptyLine]).map((line) =>
          inertProse(line),
        ),
      ].join("\n"),
    );
    if (processFlags.length) review.push(processFlagsSection(processFlags));
    const ruledOut = saved.prReview ? ruledOutFindingLines(saved) : [];
    if (ruledOut.length)
      review.push(foldedSection("Ruled out by the settle turn", ruledOut));
    const fixed = saved.prReview ? fixedFindingLines(saved) : [];
    if (fixed.length)
      review.push(
        [
          "**Fixed by the review:**",
          ...fixed.map((line) => inertProse(line)),
        ].join("\n"),
      );
  }
  if (descriptionNote) review.push(descriptionNote);
  if (state.reviewFixChecksNote)
    review.push(inertProse(state.reviewFixChecksNote));
  // The result carried a corrected body that the factory could not apply to a pull request it does not own.
  if (
    state.prEditRequired &&
    !saved.prReview &&
    state.pullRequestReview?.factoryOwned === false
  )
    review.push(
      "The review corrected the pull request body, but the factory does not own this pull request, so the corrected body was not applied.",
    );
  // Last, so an unclosed tag or code fence in the model's text cannot hide what comes after it.
  if (state.standardsReview)
    review.push(standardsReviewSection(state.standardsReview));
  const narrative = review.length ? `\n${review.join("\n\n")}\n` : "";
  // A PR whose diff against its target was empty at the reviewed head has nothing to review. A reviewer commit makes the diff non-empty.
  const comparison = state.pullRequestReview;
  const nothingToReview =
    comparison?.diffEmpty === true && published.commit === comparison.head;
  const notes = [
    unmetNote,
    reviewHadNoSource(state) ? `**${NO_SOURCE_ISSUE_NOTICE}**` : undefined,
  ].filter(Boolean);
  const top = notes.length ? `${marker}\n\n${notes.join("\n\n")}` : marker;
  // An implement run's comment then has its handoff tier, on one line. `finish` saves the same function's result
  // from the same facts. A review-only run has no tier.
  const opening = comparison ? top : `${top}\n\n${handoffLine(state)}`;
  const body = nothingToReview
    ? `${top}\n\nNothing to review in this PR: its diff against \`${comparison.targetBranch}\` (merge-base ${comparison.mergeBase}, head ${comparison.head}) is empty, so no changes were reviewed. The factory's checks for run \`${task.id}\` passed on commit ${published.commit}.\n${narrative}`
    : `${opening}\n\nFinal review of run \`${task.id}\` completed on commit ${published.commit}; the factory's checks passed on that commit.\n${narrative}`;
  return body;
}

function handoffLine(run: HandoffRun) {
  const { tier, reasons, head } = runHandoff(run);
  return `**Handoff tier: ${tier}** for commit ${head}: ${neutralizeMentions(reasons.join("; "))}`;
}
