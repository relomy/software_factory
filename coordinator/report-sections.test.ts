// The ended-run report's sections for an unusable result and an unreadable review, and the issue reporter's
// construction and fresh publish.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport, createIssueReporter } from "./report.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import type { ReasonKind } from "./reason-kind.ts";

/** A recorded turn of an unusable result: its error and, when it left one, its evidence path. */
interface Turn {
  kind: string;
  error: string;
  evidence: string | undefined;
}

/** The outcome of the comment that carries an unreadable review's raw block. */
interface ReviewComment {
  status: string;
  error?: string;
  commentId?: number;
}

/** The pull request publication of a run, as these tests record it. */
interface Publication {
  branch: string;
  commit: string;
  pullRequest: { number: number; draft: boolean };
}

/** The saved needs-human run `invalidResultState` builds; tests add a review, a publication and a head. */
interface InvalidResultRun {
  taskId: string;
  status: string;
  reasonKind: ReasonKind;
  reason: string;
  startingCommit: string;
  currentHead: string;
  checkAttempts: never[];
  history: {
    phase: string;
    status: string;
    error: string;
    invalidResult: {
      kind: string;
      error: string;
      blocks: string[];
      turns: Turn[];
    };
    modelWork?: { head: string };
  }[];
  unreadableReview?: { error: string; comment?: ReviewComment };
  publication?: Publication;
}

const START = "1".repeat(40);
const HEAD = "3".repeat(40);
const listComments = async () => [];
const createComment = async () => ({ id: 5 });

// A needs-human run whose result block stayed invalid; `turns` are the recorded turn entries.
function invalidResultState({
  turns,
  blocks = ["raw"],
  phase = "implementation",
}: {
  turns: Turn[];
  blocks?: string[];
  phase?: string;
}): InvalidResultRun {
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

const turn = (evidence: string | undefined): Turn => ({
  kind: "invalid",
  error: "bad",
  evidence,
});
const evidenceLines = (body: string) =>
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
  const session = fakeWriterSession({ mode: "explicit-credential" });
  assert.throws(
    () =>
      // @ts-expect-error TS2741: a client without listComments, on purpose
      createIssueReporter({ session, client: { createComment } }),
    /listComments and createComment/
  );
  assert.throws(
    () =>
      // @ts-expect-error TS2741: a client without createComment, on purpose
      createIssueReporter({ session, client: { listComments } }),
    /listComments and createComment/
  );
});

test("a fresh publish returns its comment id, or null when the tracker returns none", async () => {
  const session = fakeWriterSession({ mode: "explicit-credential" });
  const body = "report";
  const withId = createIssueReporter({
    session,
    client: { listComments, createComment },
  });
  assert.deepEqual(await withId.publish({ issue: 1, taskId: "t", body }), {
    status: "published",
    commentId: 5,
  });
  const withoutId = createIssueReporter({
    session,
    client: { listComments, createComment: async () => ({}) },
  });
  assert.deepEqual(await withoutId.publish({ issue: 1, taskId: "t", body }), {
    status: "published",
    commentId: null,
  });
});

const pullRequestPublication: Publication = {
  branch: "factory/raw-task",
  commit: START,
  pullRequest: { number: 7, draft: true },
};

// A review whose result block stayed invalid after the reviewer left a commit, with the comment outcome given.
function reviewState({ comment }: { comment?: ReviewComment }) {
  const state = invalidResultState({ turns: [], phase: "review" });
  state.currentHead = HEAD;
  state.history[0]!.modelWork = { head: HEAD };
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
  state.history[0]!.modelWork = { head: HEAD };
  state.publication = pullRequestPublication;
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /left as it was|could not be posted|was posted/);
});
