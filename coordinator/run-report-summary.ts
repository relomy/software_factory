export function appendRunReportSummary(
  lines: string[],
  model: { summary?: string | null },
  state: { reasonKind?: string | null }
) {
  lines.push(
    "",
    "### Summary",
    "",
    ...(model.summary ? ["Model-reported summary (unverified).", ""] : []),
    model.summary ??
      (state.reasonKind === "invalid-result"
        ? "No summary is available: the model's result report was unusable."
        : "No summary was provided by the run.")
  );
}
