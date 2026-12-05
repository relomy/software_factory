export const id = "123e4567-e89b-12d3-a456-426614174000";
export function record(status = "checks-failed", extra = {}) {
  return {
    taskId: "sample-task",
    status,
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    startingCommit: "a".repeat(40),
    currentHead: "a".repeat(40),
    request: { title: "Title", request: "Request", comments: [] },
    diagnosticsRunIds: [id],
    events: [{ type: "diagnostics-linked", runId: id }],
    history: [],
    ...extra,
  };
}
