import assert from "node:assert/strict";
import test from "node:test";
import { buildReviewCommentBody } from "./review-comment-body.ts";

const criterion = (over: Record<string, unknown>) => ({
  criterion: "It works",
  evidence: "inferred",
  location: "a.ts:1",
  reason: "no test harness builds the clock",
  redRun: null,
  barrier: null,
  command: null,
  ...over,
});

const comment = (state: Record<string, unknown>) =>
  buildReviewCommentBody({
    marker: "<!-- m -->",
    state: {
      pullRequestReview: { targetBranch: "main", mergeBase: "a", head: "b" },
      reviewFindings: [],
      reviewCriteria: [],
      standardsReview: { ran: true, verdict: "pass", text: "ok" },
      ...state,
    } as never,
    published: { commit: "b" },
    task: { id: "t" },
  });

test("process flags go in a collapsed section before the standards review, with a summary line in the open", () => {
  const text = comment({
    reviewCriteria: [
      criterion({ downgraded: "no recorded red run" }),
      criterion({ criterion: "Other", evidence: "tested" }),
    ],
  });
  assert.match(text, /- 1 of 2 criteria have no proven failing test\./u);
  const open = text.slice(0, text.indexOf("<details>"));
  assert.doesNotMatch(open, /Downgraded/u);
  assert.match(
    text,
    /<summary>Review process flags \(1\)<\/summary>\n\n- Downgraded from tested to inferred: It works \(a\.ts:1\): no recorded red run\n\n<\/details>/u,
  );
  assert.ok(
    text.indexOf("Review process flags") <
      text.indexOf("Standards review: pass"),
  );
});

test("held lines never go in the collapsed section", () => {
  const text = comment({
    reviewCriteria: [criterion({ evidence: "unverified", barrier: "input" })],
    reviewAuditFlags: [
      { kind: "refutedClaim", line: "- Flagged: a refuted claim" },
      { kind: "missing", line: "- Flagged: no audit" },
    ],
  });
  const open = text.slice(0, text.indexOf("<details>"));
  assert.match(open, /a refuted claim/u);
  assert.match(open, /Could not verify|Unmet criterion/u);
  assert.match(text, /Review process flags \(1\)[\s\S]*no audit/u);
});

test("no process flags means no collapsed process section", () => {
  const text = comment({ standardsReview: null });
  assert.doesNotMatch(text, /Review process flags/u);
  assert.match(text, /Nothing to check/u);
});

test("model text cannot close the collapsed section early", () => {
  const text = comment({
    reviewAuditFlags: [
      { kind: "missing", line: "- x </details>\n\n# hidden <summary>y" },
    ],
  });
  assert.equal(text.match(/<\/details>/giu)?.length, 2);
  assert.equal(text.match(/<details>/giu)?.length, 2);
});

test("a lone carriage return in model text cannot start a code fence that hides what follows", () => {
  const text = comment({
    reviewAuditFlags: [{ kind: "missing", line: "- x\r```\ry" }],
  });
  assert.match(text, /\n- x ``` y\n\n<\/details>/u);
});
