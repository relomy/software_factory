import assert from "node:assert/strict";
import test from "node:test";
import {
  closedRefusalCode,
  REFUSAL_LABEL,
  REQUEST_NEXT_ACTION,
  renderRefusalComment,
  reportRequestRefusal,
} from "./request-refusal.ts";
import type { RequestRefusalFacts } from "./request-refusal.ts";

const runId = "123e4567-e89b-12d3-a456-426614174000";
const facts: RequestRefusalFacts = {
  code: "no-new-input",
  message: "No new input to act on; post a comment on the issue.",
  taskId: "github-owner-repo-issue-1",
  repo: "owner/repo",
  runId,
  issue: 1,
};
// A refusal that only has to wait, so it leaves a comment and no label.
const waiting: RequestRefusalFacts = { ...facts, code: "running" };

const ATTENTION = "agent:needs-attention";

function issue(existing: { body: string }[] = []) {
  const comments = [...existing];
  const labels: { repo: string; issue: number; label: string }[] = [];
  return {
    comments,
    labels,
    tracker: async () => ({
      listComments: async () => comments,
      createComment: async (_issue: number, body: string) => {
        comments.push({ body });
        return { id: comments.length };
      },
      addIssueLabel: async (request: {
        repo: string;
        issue: number;
        label: string;
      }) => {
        labels.push(request);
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
    failing.map((tracker) => reportRequestRefusal(waiting, tracker)),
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

// The codes of an Implement or Explore request: a Review refusal names a pull request and never reaches the comment.
const requestCodes = Object.entries(REFUSAL_LABEL).filter(([code]) =>
  Object.hasOwn(REQUEST_NEXT_ACTION, code),
);
const ownerMustAct = requestCodes.filter(([, label]) => label !== null);
const waits = requestCodes.filter(([, label]) => label === null);

for (const [code, label] of ownerMustAct) {
  test(`refused/${code}: the owner must act, so the issue gets ${label}`, async () => {
    const { comments, labels, tracker } = issue();
    await reportRequestRefusal({ ...facts, code }, tracker);
    assert.equal(comments.length, 1);
    assert.deepEqual(labels, [{ repo: "owner/repo", issue: 1, label }]);
  });
}

for (const [code] of waits) {
  test(`refused/${code}: the request only has to wait, so no label is added`, async () => {
    const { labels, tracker } = issue();
    await reportRequestRefusal({ ...facts, code }, tracker);
    assert.deepEqual(labels, []);
  });
}

// The factory could not read something and nothing retries the request, so these do not count as waiting.
for (const code of ["blockers-unreadable", "routing-input-unavailable"])
  test(`refused/${code} adds ${ATTENTION}`, async () => {
    const { labels, tracker } = issue();
    await reportRequestRefusal({ ...facts, code }, tracker);
    assert.deepEqual(
      labels.map(({ label }) => label),
      [ATTENTION],
    );
  });

test("a label-only refusal posts no comment, and with no writer reports only the label's repair", async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, "error", (message: unknown) => logged.push(message));
  const { comments, labels, tracker } = issue();
  const labelOnly = { ...facts, comment: false } as const;
  assert.equal(await reportRequestRefusal(labelOnly, tracker), "skipped");
  assert.deepEqual([comments.length, labels.length, logged.length], [0, 1, 0]);
  await reportRequestRefusal(labelOnly, async () => {
    throw new Error("no session");
  });
  assert.deepEqual(logged, [
    `Could not add the ${ATTENTION} label to issue #1; add it in GitHub by hand`,
  ]);
});

test("a repeat of an owner-must-act refusal posts no second comment and still labels", async () => {
  const { comments, labels, tracker } = issue();
  await reportRequestRefusal(facts, tracker);
  assert.equal(await reportRequestRefusal(facts, tracker), "already-present");
  assert.equal(comments.length, 1);
  assert.equal(labels.length, 2);
  assert.ok(labels.every(({ label }) => label === ATTENTION));
});

test("a label that cannot be added warns with the manual repair and the refusal still reports", async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, "error", (message: unknown) => logged.push(message));
  const comments: unknown[] = [];
  const refuse = (addIssueLabel?: () => Promise<unknown>) =>
    reportRequestRefusal(facts, async () => ({
      listComments: async () => [],
      createComment: async (_issue: number, body: string) => {
        comments.push(body);
      },
      ...(addIssueLabel ? { addIssueLabel } : {}),
    }));
  const repair = `Could not add the ${ATTENTION} label to issue #1; add it in GitHub by hand`;
  assert.equal(
    await refuse(async () => {
      throw new Error("HTTP status 403");
    }),
    "posted",
  );
  // A writer with no label transport fails the same way.
  assert.equal(await refuse(), "posted");
  assert.equal(comments.length, 2);
  assert.deepEqual(logged, [repair, repair]);
});

test("a writer that cannot open leaves the label's manual repair for an owner-must-act refusal and none for a wait", async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, "error", (message: unknown) => logged.push(message));
  const noWriter = async () => {
    throw new Error("no session");
  };
  assert.equal(await reportRequestRefusal(waiting, noWriter), "failed");
  assert.deepEqual(logged, [
    "Could not post the request refusal comment on the issue",
  ]);
  logged.length = 0;
  assert.equal(await reportRequestRefusal(facts, noWriter), "failed");
  assert.deepEqual(logged, [
    "Could not post the request refusal comment on the issue",
    `Could not add the ${ATTENTION} label to issue #1; add it in GitHub by hand`,
  ]);
});
