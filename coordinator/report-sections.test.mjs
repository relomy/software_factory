import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport, createIssueReporter } from "./report.mjs";

const START = "1".repeat(40);
const HEAD = "3".repeat(40);
const listComments = async () => [];
const createComment = async () => ({ id: 5 });

// A needs-human run whose result block stayed invalid; `turns` are the recorded turn entries.
function invalidResultState({
  turns,
  blocks = ["raw"],
  phase = "implementation",
}) {
  return {
    taskId: "raw-task",
    status: "needs-human",
    reasonKind: "invalid-result",
    reason: "invalid",
    startingCommit: START,
    currentHead: START,
    checkAttempts: [],
    history: [
      {
        phase,
        status: "invalid-result",
        error: "bad",
        invalidResult: { kind: "invalid", error: "bad", blocks, turns },
      },
    ],
  };
}

const turn = (evidence) => ({ kind: "invalid", error: "bad", evidence });
const evidenceLines = (body) =>
  body
    .split("\n")
    .filter((line) => line.startsWith("- ") && line.includes("evidence/"));

test("only the resumed turn having evidence is labelled resumed, not first", () => {
  const body = buildRunReport(
    invalidResultState({ turns: [turn(undefined), turn("evidence/r-2.json")] })
  );
  assert.deepEqual(evidenceLines(body), ["- resumed turn: evidence/r-2.json"]);
});

test("only the first turn having evidence is labelled first", () => {
  const body = buildRunReport(
    invalidResultState({ turns: [turn("evidence/r-1.json"), turn(undefined)] })
  );
  assert.deepEqual(evidenceLines(body), ["- first turn: evidence/r-1.json"]);
});

test("both turns having evidence are labelled first then resumed", () => {
  const body = buildRunReport(
    invalidResultState({
      turns: [turn("evidence/r-1.json"), turn("evidence/r-2.json")],
    })
  );
  assert.deepEqual(evidenceLines(body), [
    "- first turn: evidence/r-1.json",
    "- resumed turn: evidence/r-2.json",
  ]);
});

test("a single recorded turn is labelled plainly as a turn", () => {
  const body = buildRunReport(
    invalidResultState({ turns: [turn("evidence/r-1.json")] })
  );
  assert.deepEqual(evidenceLines(body), ["- turn: evidence/r-1.json"]);
});

test("a single raw block is labelled plainly and several are numbered", () => {
  const one = buildRunReport(invalidResultState({ turns: [], blocks: ["a"] }));
  assert.match(one, /^Raw block:$/m);
  assert.doesNotMatch(one, /Raw block \d/);
  const two = buildRunReport(
    invalidResultState({ turns: [], blocks: ["a", "b"] })
  );
  assert.match(two, /^Raw block 1 of 2:$/m);
  assert.match(two, /^Raw block 2 of 2:$/m);
  assert.doesNotMatch(two, /^Raw block:$/m);
});

test("the issue reporter requires both listComments and createComment at construction", () => {
  const credential = "tok";
  assert.throws(
    () => createIssueReporter({ credential, client: { createComment } }),
    /listComments and createComment/
  );
  assert.throws(
    () => createIssueReporter({ credential, client: { listComments } }),
    /listComments and createComment/
  );
});

test("a fresh publish returns its comment id, or null when the tracker returns none", async () => {
  const credential = "tok";
  const body = "report";
  const withId = createIssueReporter({
    credential,
    client: { listComments, createComment },
  });
  assert.deepEqual(await withId.publish({ issue: 1, taskId: "t", body }), {
    status: "published",
    commentId: 5,
  });
  const withoutId = createIssueReporter({
    credential,
    client: { listComments, createComment: async () => ({}) },
  });
  assert.deepEqual(await withoutId.publish({ issue: 1, taskId: "t", body }), {
    status: "published",
    commentId: null,
  });
});

const pullRequestPublication = {
  branch: "factory/raw-task",
  commit: START,
  pullRequest: { number: 7, draft: true },
};

// A review whose result block stayed invalid after the reviewer left a commit, with the comment outcome given.
function reviewState({ comment }) {
  const state = invalidResultState({ turns: [], phase: "review" });
  state.currentHead = HEAD;
  state.history[0].modelWork = { head: HEAD };
  state.unreadableReview = { error: "bad", ...(comment ? { comment } : {}) };
  state.publication = pullRequestPublication;
  return state;
}

test("a review comment that failed to post names its error and is never reported as posted", () => {
  const body = buildRunReport(
    reviewState({ comment: { status: "failed", error: "x" } })
  );
  assert.ok(
    body.includes("could not be posted on the pull request as a comment (x).")
  );
  assert.doesNotMatch(body, /was posted/);
});

test("a review with no comment record says no comment was written", () => {
  const body = buildRunReport(reviewState({}));
  assert.ok(body.includes("(no comment was written)"));
  assert.doesNotMatch(body, /was posted/);
});

test("a posted review comment is reported as posted", () => {
  const body = buildRunReport(
    reviewState({ comment: { status: "posted", commentId: 9 } })
  );
  assert.ok(
    body.includes("The raw block was posted on the pull request as a comment.")
  );
  assert.doesNotMatch(body, /could not be posted/);
});

test("an implementation invalid result with a pull request has no review-only lines", () => {
  const state = invalidResultState({ turns: [] });
  state.currentHead = HEAD;
  state.history[0].modelWork = { head: HEAD };
  state.publication = pullRequestPublication;
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /left as it was|could not be posted|was posted/);
});

// A checks-failed run whose last attempt attributes each failing check as given.
function checksState(attribution, baselineChecks = { commit: START }) {
  return {
    taskId: "red-task",
    status: "checks-failed",
    startingCommit: START,
    currentHead: HEAD,
    checkAttempts: [{ head: HEAD, result: "failed", attribution }],
    baselineChecks,
    history: [],
  };
}
const pre = (check) => ({ check, attribution: "pre-existing" });

test("mixed pre-existing and new failures are not reported as main already red", () => {
  const body = buildRunReport(
    checksState([pre("lint"), { check: "test", attribution: "new" }])
  );
  assert.doesNotMatch(body, /Main is already red/);
  assert.match(body, /- Failing check lint: pre-existing at commit 3{40}/);
  assert.match(body, /- Failing check test: new at commit 3{40}/);
});

test("pre-existing and unknown failures are not reported as main already red", () => {
  const unknown = {
    check: "test",
    attribution: "unknown",
    reason: "no-baseline",
    evidence: { commit: START },
  };
  const body = buildRunReport(checksState([pre("lint"), unknown]));
  assert.doesNotMatch(body, /Main is already red/);
  assert.match(body, /- Failing check lint: pre-existing at commit 3{40}/);
  assert.match(body, /- Failing check test: unknown at commit 3{40}/);
});

test("all pre-existing failures report main already red with unique check names and the starting commit", () => {
  const body = buildRunReport(
    checksState([pre("lint"), pre("lint"), pre("test")])
  );
  assert.ok(
    body.includes(
      `Main is already red: lint, test fails on the starting commit ${START}, so these failures are not caused by this run.`
    )
  );
  assert.match(
    body,
    /Failing on the starting commit:\n- lint\n- lint\n- test\n/
  );
  assert.match(body, /No changes were published\. Fix main, then re-run\./);
});

test("baseline findings, when recorded, name the failures on the starting commit", () => {
  const body = buildRunReport(
    checksState([pre("lint")], { commit: START, findings: ["lint: rule x"] })
  );
  assert.match(body, /Failing on the starting commit:\n- lint: rule x\n/);
  assert.doesNotMatch(body, /\n- lint\n/);
});

test("a published run on a red main is told only to fix main", () => {
  const state = checksState([pre("lint")]);
  state.publication = { branch: "factory/red-task" };
  const body = buildRunReport(state);
  assert.match(body, /^Fix main, then re-run\.$/m);
  assert.doesNotMatch(body, /No changes were published/);
});
