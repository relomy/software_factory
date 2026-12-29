// The execution identity and shared facts a saved record already carries. A leaf module (no coordinator imports) so
// the abandonment command, status, the engine and the activity admission check agree on one definition.

// Every end status a saved engine outcome can carry (what `status` treats as terminal).
export const TERMINAL_STATUSES = new Set([
  "failed",
  "checks-failed",
  "needs-human",
  "human-review",
  "triage",
  "readiness-complete",
]);

/** How an `update-branch` run ended: the branch already had the base, the merge was pushed, or nothing was pushed
 * because a person is needed, the setup or checks failed on the merge commit, or the push was rejected. */
export const UPDATE_BRANCH_OUTCOMES = [
  "up-to-date",
  "updated",
  "needs-human",
  "checks-failed",
  "push-rejected",
] as const;

/** The `update-branch` ends that need the owner: the pull request gets `agent:needs-attention`. */
export const UPDATE_BRANCH_NEEDS_OWNER: readonly string[] = [
  "needs-human",
  "checks-failed",
  "push-rejected",
];

// The shape of a coordinator task id (also the saved record's file name).
export const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const RUN_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// The shape of a full commit hash a saved record names, such as its starting commit.
export const COMMIT = /^[0-9a-f]{40}$/u;

// The longest operator-supplied free text (abandonment reason or evidence) that is saved.
export const OPERATOR_TEXT_LIMIT = 2000;

/** The fields of a saved record that name its execution. */
export interface ExecutionRecord {
  kind?: string;
  runId?: unknown;
  diagnosticsRunIds?: unknown;
  events?: unknown;
}

interface LinkEvent {
  type?: string;
  runId?: string;
}

export function ambiguousExecutionRun(
  state: ExecutionRecord,
  taskId: string | undefined,
): boolean {
  if (executionRun(state, taskId).runId) return false;
  return (
    (state.diagnosticsRunIds !== undefined &&
      (!Array.isArray(state.diagnosticsRunIds) ||
        state.diagnosticsRunIds.length > 0)) ||
    (Array.isArray(state.events) &&
      state.events.some(
        (event: LinkEvent | undefined) => event?.type === "diagnostics-linked",
      )) ||
    (state.kind === "explore" && state.runId !== undefined)
  );
}

/** Which kind of execution a saved record is: an Explore run, or (otherwise) an engine task. */
export const recordKind = (record?: ExecutionRecord | null): string =>
  record?.kind === "explore" ? "explore" : "engine";

/**
 * The execution a saved record describes, from the identity the record already carries: an engine record's
 * last diagnostics-linked run, or an Explore record's own run id. `runId` is null when neither is available.
 */
export function executionRun(
  state: ExecutionRecord,
  taskId: string | undefined,
): { runId: string | null; provenance: string } {
  const ids: unknown[] = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const links = (Array.isArray(state.events) ? state.events : []).filter(
    (event: LinkEvent | undefined) => event?.type === "diagnostics-linked",
  );
  const last = ids.at(-1);
  if (
    typeof last === "string" &&
    last.length > 0 &&
    links.at(-1)?.runId === last &&
    ids.filter((id: unknown) => id === last).length === 1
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
