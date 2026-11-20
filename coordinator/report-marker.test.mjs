import assert from "node:assert/strict";
import test from "node:test";
import { createIssueReporter, reportMarker } from "./report.mjs";

test("retry reports create a run-specific comment and update only themselves", async () => {
  const oldMarker = reportMarker("task");
  const runId = "11111111-1111-4111-8111-111111111111";
  const retryMarker = reportMarker("task", runId);
  const comments = [{ id: 1, body: `${oldMarker}\noriginal` }];
  const calls = [];
  const reporter = createIssueReporter({
    credential: "test",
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
        comments.find((item) => item.id === id).body = body;
        return { id };
      },
    },
  });
  await reporter.publish({
    issue: 1,
    taskId: "task",
    runId,
    body: `${retryMarker}\nretry`,
  });
  await reporter.publish({
    issue: 1,
    taskId: "task",
    runId,
    body: `${retryMarker}\nretry revised`,
  });
  assert.deepEqual(calls, ["create", "update:2"]);
  assert.match(comments[0].body, /original/);
  assert.notEqual(retryMarker, oldMarker);
  assert.ok(!retryMarker.includes(oldMarker));
});
