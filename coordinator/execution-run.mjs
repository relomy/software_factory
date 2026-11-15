// The execution identity a saved record already carries. A leaf module (no coordinator imports) so both the
// abandonment command and the activity admission/repair checks can match an operator decision to its execution.

/**
 * The execution a saved record describes, from the identity the record already carries: an engine record's
 * last diagnostics-linked run, or an Explore record's own run id. `runId` is null when neither is available.
 */
export function executionRun(state, taskId) {
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const links = (Array.isArray(state.events) ? state.events : []).filter(
    (event) => event?.type === "diagnostics-linked"
  );
  const last = ids.at(-1);
  if (
    typeof last === "string" &&
    last.length > 0 &&
    links.at(-1)?.runId === last &&
    ids.filter((id) => id === last).length === 1
  )
    return {
      runId: last,
      provenance: "last diagnostics-linked state execution",
    };
  if (
    state.kind === "explore" &&
    typeof state.runId === "string" &&
    state.runId.length > 0 &&
    state.runId === taskId
  )
    return { runId: state.runId, provenance: "explicit Explore state run ID" };
  return { runId: null, provenance: "unknown" };
}
