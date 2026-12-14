import {
  formatReviewDetails,
  formatReviewSummary,
} from "./run-report-summary.ts";
import { runHandoff, type HandoffRun } from "./handoff-tier.ts";

export function buildReviewCommentBody({
  marker,
  state,
  published,
  task,
}: {
  marker: string;
  state: HandoffRun & {
    reviewSummary?: string | null;
    reviewDetails?: string | null;
    pullRequestReview?: {
      diffEmpty?: boolean;
      targetBranch: string;
      mergeBase: string;
      head: string;
    } | null;
  };
  published: { commit: string };
  task: { id: string };
}) {
  const review = [];
  if (state.reviewSummary)
    review.push(formatReviewSummary(state.reviewSummary));
  if (state.reviewDetails)
    review.push(formatReviewDetails(state.reviewDetails));
  const narrative = review.length ? `\n${review.join("\n\n")}\n` : "";
  // A PR whose diff against its target was empty at the reviewed head has nothing to review. A reviewer commit makes the diff non-empty.
  const comparison = state.pullRequestReview;
  const nothingToReview =
    comparison?.diffEmpty === true && published.commit === comparison.head;
  // An implement run's comment opens with its handoff tier, on one line. `finish` saves the same function's result
  // from the same facts. A review-only run has no tier.
  const opening = comparison ? marker : `${marker}\n\n${handoffLine(state)}`;
  const body = nothingToReview
    ? `${marker}\n\nNothing to review in this PR: its diff against \`${comparison.targetBranch}\` (merge-base ${comparison.mergeBase}, head ${comparison.head}) is empty, so no changes were reviewed. Final checks of run \`${task.id}\` passed on commit ${published.commit}.\n${narrative}`
    : `${opening}\n\nFinal review of run \`${task.id}\` completed on commit ${published.commit}; final checks passed on that commit.\n${narrative}`;
  return body;
}

function handoffLine(run: HandoffRun) {
  const { tier, reasons, head } = runHandoff(run);
  return `**Handoff tier: ${tier}** for commit ${head}: ${reasons.join("; ")}`;
}
