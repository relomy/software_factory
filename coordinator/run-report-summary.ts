import { neutralizeMarkers } from "./markers.ts";
import type { ReasonKind } from "./reason-kind.ts";
import { readRunOutcome } from "./run-outcome-read.ts";

export function formatReviewSummary(summary: string) {
  return `Review summary (model-reported, unverified)\n\n${neutralizeMarkers(summary)}`;
}

export function formatReviewDetails(details: string) {
  return `Review details (model-reported, unverified)\n\n${neutralizeMarkers(details)}`;
}

export function appendRunReportSummary(
  lines: string[],
  model: { summary?: string | null },
  state: {
    status?: string;
    reasonKind?: ReasonKind | null;
    reviewSummary?: string | null;
    reviewDetails?: string | null;
    reviewCommentPosted?: boolean;
    unpushedReviewCommit?: string;
  }
) {
  const summaries: string[] = [];
  if (model.summary) {
    summaries.push(
      `Implementation summary (model-reported, unverified)\n\n${neutralizeMarkers(model.summary)}`
    );
  }
  if (state.reviewSummary)
    summaries.push(formatReviewSummary(state.reviewSummary));
  if (
    state.reviewDetails &&
    (!state.reviewCommentPosted || !state.reviewSummary)
  )
    summaries.push(formatReviewDetails(state.reviewDetails));
  if (summaries.length === 0) {
    const outcome = readRunOutcome(state);
    summaries.push(
      outcome.status === "needs-human" &&
        outcome.reasonKind === "invalid-result"
        ? "No summary is available: the model's result report was unusable."
        : "No summary was provided by the run."
    );
  }
  lines.push("", "### Summary", "", summaries.join("\n\n"));
  if (state.unpushedReviewCommit)
    lines.push(
      "",
      `Reviewer commit ${state.unpushedReviewCommit} was not pushed.`
    );
}
