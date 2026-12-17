import { neutralizeMarkers } from "./markers.ts";
import type { EndDetails } from "./run-outcome.ts";
import { endedOnInvalidResult, readRunOutcome } from "./run-outcome-read.ts";

export function formatReviewSummary(summary: string) {
  return `Review summary (model-reported, unverified)\n\n${neutralizeMarkers(summary)}`;
}

export function formatReviewDetails(details: string) {
  return `Review details (model-reported, unverified)\n\n${neutralizeMarkers(details)}`;
}

// `state` names its status, which the run outcome reads with the reason kind: only a `needs-human` end saves
// `invalid-result`.
export function appendRunReportSummary(
  lines: string[],
  model: { summary?: string | null },
  state: {
    status: string;
    reasonKind?: EndDetails["reasonKind"] | null;
    reviewSummary?: string | null;
    reviewDetails?: string | null;
    reviewCommentPosted?: boolean;
    unpushedReviewCommit?: string;
    // Each repair of the pull request body's issue references, as a warning.
    prBodyRepairs?: string[];
  },
) {
  const summaries: string[] = [];
  if (model.summary) {
    summaries.push(
      `Implementation summary (model-reported, unverified)\n\n${neutralizeMarkers(model.summary)}`,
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
  if (state.prBodyRepairs?.length)
    lines.push(
      "",
      "Warnings:",
      ...state.prBodyRepairs.map((warning) => `- ${warning}`),
    );
}
