import { inertProse } from "./mentions.ts";
import type { SavedTitleCheck } from "./invalid-pr-title.ts";
import type { EndDetails } from "./run-outcome.ts";
import { endedOnInvalidResult, readRunOutcome } from "./run-outcome-read.ts";
import { readReview, type SavedReviewState } from "./saved-review.ts";

export function formatReviewSummary(summary: string) {
  return `Review summary (model-reported, unverified)\n\n${inertProse(summary)}`;
}

export function formatReviewDetails(details: string) {
  return `Review details (model-reported, unverified)\n\n${inertProse(details)}`;
}

function reviewCommentLink(prUrl: string | undefined, commentId: unknown) {
  if (!prUrl || !/^https:\/\/[\w.:-]+\/(?:[\w.-]+\/)*pull\/\d+$/iu.test(prUrl))
    return null;
  if (typeof commentId !== "string" && typeof commentId !== "number")
    return null;
  const id = String(commentId);
  return /^[1-9]\d*$/u.test(id) ? `${prUrl}#issuecomment-${id}` : null;
}

// `state` names its status, which the run outcome reads with the reason kind: only a `needs-human` end saves
// `invalid-result`.
export function appendRunReportSummary(
  lines: string[],
  model: { summary?: string | null },
  state: SavedReviewState & {
    status: string;
    reasonKind?: EndDetails["reasonKind"] | null;
    // review-publication.ts saves the confirmed ID before marking the PR ready.
    // Older states saved only the confirmation, then the ID under review after completing publication.
    reviewCommentId?: number | string | null;
    reviewCommentPosted?: boolean;
    review?: { commentId?: number | string | null } | null;
    publication?: { pullRequest?: { url?: string } | null } | null;
    unpushedReviewCommit?: string;
    // Each repair of the pull request body's issue references, as a warning.
    prBodyRepairs?: string[];
    // Absent in a run saved before the title check was recorded.
    titleCheck?: SavedTitleCheck;
  },
) {
  const summaries: string[] = [];
  if (model.summary) {
    summaries.push(
      `Implementation summary (model-reported, unverified)\n\n${inertProse(model.summary)}`,
    );
  }
  const reviewLink = reviewCommentLink(
    state.publication?.pullRequest?.url,
    state.reviewCommentId ??
      (state.reviewCommentPosted === true ? state.review?.commentId : null),
  );
  if (reviewLink) {
    summaries.push(`[Review comment](${reviewLink})`);
  } else {
    const { summary, details } = readReview(state);
    if (summary) summaries.push(formatReviewSummary(summary));
    if (details) summaries.push(formatReviewDetails(details));
  }
  if (summaries.length === 0) {
    summaries.push(
      endedOnInvalidResult(readRunOutcome(state))
        ? "No summary is available: the model's result report was unusable."
        : "No summary was provided by the run.",
    );
  }
  lines.push("", "### Summary", "", summaries.join("\n\n"));
  if (state.unpushedReviewCommit)
    lines.push(
      "",
      `Reviewer commit ${state.unpushedReviewCommit} was not pushed.`,
    );
  const warnings = [
    ...(state.prBodyRepairs ?? []),
    ...(state.titleCheck === "not-checked"
      ? [
          "The pull request title was not checked: no commit-msg hook was found in the target repository.",
        ]
      : []),
  ];
  if (warnings.length)
    lines.push("", "Warnings:", ...warnings.map((warning) => `- ${warning}`));
}
