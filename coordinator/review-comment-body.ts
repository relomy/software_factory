import type { AuditFlag } from "./review-audit.ts";
import {
  formatReviewDetails,
  formatReviewSummary,
} from "./run-report-summary.ts";
import { neutralizeMarkers } from "./markers.ts";
import type { ReviewCriterion, ReviewFinding } from "./review-findings.ts";
import {
  checkBeforeMergingParts,
  fixedFindingLines,
  reviewOutcome,
  ruledOutFindingLines,
  savedReviewGate,
  type SavedReviewGate,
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
  const safe = (line: string) =>
    neutralizeMarkers(line)
      .replaceAll(/\s*[\r\n]\s*/gu, " ")
      .replaceAll(/<(\/?)(details|summary)/giu, "<\\$1$2");
  return [
    "<details>",
    `<summary>${title} (${lines.length})</summary>`,
    "",
    ...lines.map(safe),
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
}: {
  marker: string;
  state: HandoffRun & {
    reviewSummary?: string | null;
    reviewDetails?: string | null;
    reviewFindings?: ReviewFinding[] | null;
    reviewCriteria?: ReviewCriterion[] | null;
    reviewAuditFlags?: AuditFlag[] | null;
    // Set for a pull request review (ADR 0019): findings only, and the fixes it made are listed beside them.
    reviewPrReview?: boolean;
    // The one line about the checks the review's fix commits failed, and what became of them.
    reviewFixChecksNote?: string | null;
    reviewGate?: SavedReviewGate | null;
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
}) {
  const review = [];
  if (state.reviewSummary)
    review.push(formatReviewSummary(state.reviewSummary));
  if (state.reviewDetails)
    review.push(formatReviewDetails(state.reviewDetails));
  // The coordinator writes "Check before merging" from the structured result, so the list is complete by construction.
  if (state.reviewFindings || state.reviewCriteria) {
    const result = {
      findings: state.reviewFindings ?? [],
      criteria: state.reviewCriteria ?? [],
      auditFlags: state.reviewAuditFlags ?? [],
      testFileCheck: savedReviewGate(state.reviewGate)?.testFileCheck,
      prReview: state.reviewPrReview === true,
    };
    const held = reviewOutcome(result).held;
    // A pull request the factory does not own is never converted or marked ready, so it is not said to be a draft.
    const owned = state.pullRequestReview?.factoryOwned !== false;
    const { needsAction, processFlags, emptyLine } =
      checkBeforeMergingParts(result);
    review.push(
      [
        "**Check before merging:**",
        ...(held
          ? [
              owned
                ? "The pull request stays a draft: the review left a required finding unresolved or a criterion unmet."
                : "The review left a required finding unresolved or a criterion unmet. The factory does not own this pull request, so it left its draft state as it was.",
            ]
          : []),
        ...(needsAction.length ? needsAction : [emptyLine]).map(
          neutralizeMarkers,
        ),
      ].join("\n"),
    );
    if (processFlags.length) review.push(processFlagsSection(processFlags));
    const ruledOut = result.prReview ? ruledOutFindingLines(result) : [];
    if (ruledOut.length)
      review.push(foldedSection("Ruled out by the settle turn", ruledOut));
    const fixed = result.prReview ? fixedFindingLines(result) : [];
    if (fixed.length)
      review.push(
        ["**Fixed by the review:**", ...fixed.map(neutralizeMarkers)].join(
          "\n",
        ),
      );
  }
  if (state.reviewFixChecksNote)
    review.push(neutralizeMarkers(state.reviewFixChecksNote));
  // The result carried a corrected body that the factory could not apply to a pull request it does not own.
  if (
    state.prEditRequired &&
    !state.reviewPrReview &&
    state.pullRequestReview?.factoryOwned === false
  )
    review.push(
      "The review corrected the pull request body, but the factory does not own this pull request, so the corrected body was not applied.",
    );
  // Last, so an unclosed tag or code fence in the model's text cannot hide what comes after it.
  if (state.standardsReview && !state.reviewPrReview)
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
  return `**Handoff tier: ${tier}** for commit ${head}: ${reasons.join("; ")}`;
}
