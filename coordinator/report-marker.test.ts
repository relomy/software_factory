import assert from "node:assert/strict";
import test from "node:test";
import { createIssueReporter, reportMarker, reportRun } from "./report.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";

test("retry reports create a run-specific comment and update only themselves", async () => {
  const oldMarker = reportMarker("task");
  const runId = "11111111-1111-4111-8111-111111111111";
  const retryMarker = reportMarker("task", runId);
  const comments = [{ id: 1, body: `${oldMarker}\noriginal` }];
  const calls: string[] = [];
  const reporter = createIssueReporter({
    session: fakeWriterSession({ mode: "explicit-credential" }),
    client: {
      listComments: async () => comments,
      createComment: async (_issue, body) => {
        calls.push("create");
        const item = { id: 2, body };
        comments.push(item);
        return item;
      },
      updateComment: async (_issue, id, body) => {
        calls.push(`update:${id}`);
        comments.find((item) => item.id === id)!.body = body;
        return { id };
      },
    },
  });
  const report = { issue: 1, reporter };
  const state = {
    taskId: "task",
    status: "failed",
    publicationNeedsAttention: true,
    retryOf: {
      runId: "33333333-3333-4333-8333-333333333333",
      status: "needs-human",
      reasonKind: "question",
    },
    runNumber: 2,
    startingCommit: "a".repeat(40),
    diagnosticsRunIds: [runId],
    events: [{ type: "diagnostics-linked", runId }],
  };
  assert.equal((await reportRun({ report, state })).status, "published");
  const recoveryId = "22222222-2222-4222-8222-222222222222";
  state.diagnosticsRunIds.push(recoveryId);
  state.events.push({ type: "diagnostics-linked", runId: recoveryId });
  state.status = "human-review";
  assert.equal((await reportRun({ report, state })).status, "updated");
  assert.equal((await reportRun({ report, state })).status, "already-current");
  state.diagnosticsRunIds[0] = "/private/invalid-id";
  assert.equal((await reportRun({ report, state })).status, "failed");
  assert.deepEqual(calls, ["create", "update:2"]);
  assert.equal(comments[0]!.body, `${oldMarker}\noriginal`);
  assert.ok(comments[1]!.body.startsWith(retryMarker));
  assert.notEqual(retryMarker, oldMarker);
  assert.ok(!retryMarker.includes(oldMarker));
});
