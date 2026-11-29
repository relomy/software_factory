import { neutralizeMarkers } from "./markers.mjs";

export function formatReviewSummary(summary: string) {
  return `Review summary (model-reported, unverified)\n\n${neutralizeMarkers(summary)}`;
}

export function appendRunReportSummary(
  lines: string[],
  model: { summary?: string | null },
  state: {
    reasonKind?: string | null;
    reviewSummary?: string | null;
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
  if (summaries.length === 0) {
    summaries.push(
      state.reasonKind === "invalid-result"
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
