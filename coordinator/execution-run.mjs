// The execution identity and shared facts a saved record already carries. A leaf module (no coordinator imports) so
// the abandonment command, status, the engine and the activity admission/repair checks agree on one definition.

// Every end status a saved engine outcome can carry (what `status` treats as terminal).
export const TERMINAL_STATUSES = new Set([
  "failed",
  "checks-failed",
  "needs-human",
  "human-review",
  "triage",
  "readiness-complete",
]);

// The shape of a coordinator task id (also the saved record's file name).
export const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const RUN_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

// The longest operator-supplied free text (abandonment reason or evidence, repair acknowledgement) that is saved.
export const OPERATOR_TEXT_LIMIT = 2000;

export function ambiguousExecutionRun(state, taskId) {
  if (executionRun(state, taskId).runId) return false;
  return (
    (state.diagnosticsRunIds !== undefined &&
      (!Array.isArray(state.diagnosticsRunIds) ||
        state.diagnosticsRunIds.length > 0)) ||
    (Array.isArray(state.events) &&
      state.events.some((event) => event?.type === "diagnostics-linked")) ||
    (state.kind === "explore" && state.runId !== undefined)
  );
}

/** Which kind of execution a saved record is: an Explore run, or (otherwise) an engine task. */
export const recordKind = (record) =>
  record?.kind === "explore" ? "explore" : "engine";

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
