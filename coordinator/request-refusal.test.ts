import assert from "node:assert/strict";
import test from "node:test";
import {
  closedRefusalCode,
  renderRefusalComment,
  reportRequestRefusal,
} from "./request-refusal.ts";
import type { RequestRefusalFacts } from "./request-refusal.ts";

const runId = "123e4567-e89b-12d3-a456-426614174000";
const facts: RequestRefusalFacts = {
  code: "no-new-input",
  message: "No new input to act on; post a comment on the issue.",
  taskId: "github-owner-repo-issue-1",
  runId,
  issue: 1,
};

function issue(existing: { body: string }[] = []) {
  const comments = [...existing];
  return {
    comments,
    tracker: async () => ({
      listComments: async () => comments,
      createComment: async (_issue: number, body: string) => {
        comments.push({ body });
        return { id: comments.length };
      },
    }),
  };
}

test("the comment carries a marker, the closed code, its reason and the next action", () => {
  const body = renderRefusalComment(facts);
  assert.ok(
    body.startsWith(
      `<!-- software-factory-request-refusal:github-owner-repo-issue-1:${runId}:no-new-input -->`,
    ),
  );
  assert.match(body, /Refusal: `no-new-input`/u);
  assert.match(body, /Reason: No new input to act on/u);
  assert.match(
    body,
    /Next action: Post a comment on the issue, then request again\./u,
  );
});

test("a code outside the closed set reads as not-retryable, and a bad run id as unrecorded", () => {
  assert.equal(closedRefusalCode("anything else"), "not-retryable");
  assert.equal(closedRefusalCode(undefined), "not-retryable");
  const body = renderRefusalComment({
    ...facts,
    code: "-->injected",
    runId: "x -->",
    message: undefined,
  });
  assert.match(
    body,
    /^<!-- software-factory-request-refusal:github-owner-repo-issue-1:unrecorded:not-retryable -->/u,
  );
  assert.doesNotMatch(body, /injected|Reason:/u);
});

test("a refusal posts one comment and a repeat of the same request posts none", async () => {
  const { comments, tracker } = issue();
  assert.equal(await reportRequestRefusal(facts, tracker), "posted");
  assert.equal(await reportRequestRefusal(facts, tracker), "already-present");
  assert.equal(comments.length, 1);
});

test("a different saved run, code or task is a different request", async () => {
  const { comments, tracker } = issue();
  await reportRequestRefusal(facts, tracker);
  const others = [
    { runId: "223e4567-e89b-12d3-a456-426614174000" },
    { runId: null },
    { code: "cap-reached" },
    { taskId: "github-owner-repo-issue-2" },
  ];
  const statuses = await Promise.all(
    others.map((other) =>
      reportRequestRefusal({ ...facts, ...other }, tracker),
    ),
  );
  assert.deepEqual(statuses, ["posted", "posted", "posted", "posted"]);
  assert.equal(comments.length, 5);
});

test("an unrelated comment on the issue does not suppress the refusal", async () => {
  const { comments, tracker } = issue([{ body: "A human wrote: refused" }]);
  assert.equal(await reportRequestRefusal(facts, tracker), "posted");
  assert.equal(comments.length, 2);
});

test("a writer that cannot open, list or post leaves the refusal unreported and throws nothing", async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, "error", (message: unknown) => logged.push(message));
  let posts = 0;
  const failing = [
    async () => {
      throw new Error("no session");
    },
    async () => undefined,
    async () => ({
      listComments: async () => {
        throw new Error("HTTP status 502");
      },
      createComment: async () => {
        posts += 1;
      },
    }),
    async () => ({
      listComments: async () => [],
      createComment: async () => {
        posts += 1;
        throw new Error("HTTP status 500");
      },
    }),
  ];
  const statuses = await Promise.all(
    failing.map((tracker) => reportRequestRefusal(facts, tracker)),
  );
  assert.deepEqual(statuses, ["failed", "failed", "failed", "failed"]);
  // One post attempt at most per refusal: no second write path.
  assert.equal(posts, 1);
  assert.equal(logged.length, failing.length);
  assert.ok(
    logged.every(
      (message) =>
        message === "Could not post the request refusal comment on the issue",
    ),
  );
});
