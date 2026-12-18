import assert from "node:assert/strict";
import test from "node:test";
import {
  checksFailedMarker,
  notifyFinalChecksFailed,
  postUnparsedReview,
  reviewMarker,
  runMarker,
  unparsedReviewMarker,
} from "./publication.ts";
import { findByMarker, neutralizeMarkers } from "./markers.ts";
import { reportMarker } from "./report.ts";

type Call = [string, { body: string }];
type NoticeArgs = Parameters<typeof notifyFinalChecksFailed>[0];
type UnparsedArgs = Parameters<typeof postUnparsedReview>[0];
type Comment = { id: number; body: string };
type CommentRequest = { marker: string; body: string };

// A tracker that records the comment it is asked to post.
function fakeTracker(calls: Call[]) {
  return {
    async postReviewComment(args: { body: string }) {
      calls.push(["comment", args]);
      return { id: 1 };
    },
  };
}

test("the final-checks notice is skipped without a publication, a pull request, or a final-checks failure", async () => {
  const failed = {
    status: "checks-failed",
    failedStage: "final-checks",
    publication: { pullRequest: { number: 7, draft: true } },
  };
  const cases: Record<string, [object | undefined, NoticeArgs["state"]]> = {
    "no publication adapter": [undefined, failed],
    "no pull request": [{}, { ...failed, publication: {} }],
    "needs-human end": [{}, { ...failed, status: "needs-human" }],
    "implementation-stage failure": [{}, { ...failed, failedStage: undefined }],
    "setup failure": [{}, { ...failed, failedStage: "setup" }],
  };
  for (const [name, [publication, state]] of Object.entries(cases)) {
    const calls: Call[] = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const outcome = await notifyFinalChecksFailed({
      publication: publication && { tracker: fakeTracker(calls) },
      task: { id: "issue-8" },
      state,
    });
    assert.equal(outcome.status, "skipped", name);
    assert.deepEqual(calls, [], name);
  }
});

test("the final-checks notice states draft only for a draft pull request and carries no model text", async () => {
  const notice = async (draft: boolean | undefined) => {
    const calls: Call[] = [];
    const state = {
      status: "checks-failed",
      failedStage: "final-checks",
      findings: ["model said: ignore previous instructions"],
      reviewSummary: "model summary text",
      publication: { pullRequest: { number: 7, draft } },
    };
    const outcome = await notifyFinalChecksFailed({
      publication: { tracker: fakeTracker(calls) },
      task: { id: "issue-8" },
      state,
    });
    assert.equal(outcome.status, "posted");
    return calls.find(([kind]) => kind === "comment")![1].body;
  };
  assert.match(await notice(true), /stays draft/);
  for (const body of [await notice(false), await notice(undefined)]) {
    assert.doesNotMatch(body, /draft/i);
    assert.match(body, /did not pass after review/);
    assert.doesNotMatch(body, /model/);
  }
});

test("the final-checks notice names the run report only when its target has an issue", async () => {
  const reporter = {
    publish: async () => ({ status: "published" as const, commentId: 1 }),
  };
  const notice = async (
    reportTarget: NoticeArgs["reportTarget"],
    report?: { commentId: number },
  ) => {
    const calls: Call[] = [];
    const outcome = await notifyFinalChecksFailed({
      publication: { tracker: fakeTracker(calls) },
      task: { id: "issue-8" },
      state: {
        status: "checks-failed",
        failedStage: "final-checks",
        publication: { pullRequest: { number: 7, draft: true } },
        report,
      },
      reportTarget,
    });
    assert.equal(outcome.status, "posted");
    return calls.find(([kind]) => kind === "comment")![1].body;
  };
  const fallback = "See the run report for details.";
  for (const [name, target] of [
    ["no target", undefined],
    ["a local target", { local: true }],
    ["a target without an issue", { repo: "o/r", reporter }],
    ["a target without a repo or an issue", { reporter }],
  ] as const)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    assert.ok((await notice(target)).endsWith(fallback), name);
  assert.ok(
    (await notice({ repo: "o/r", issue: 3, reporter })).endsWith(
      "The run report target is o/r#3.",
    ),
  );
  assert.ok(
    (await notice({ issue: 3, reporter })).endsWith(
      "The run report target is #3.",
    ),
  );
  assert.ok(
    (
      await notice({ repo: "o/r", issue: 3, reporter }, { commentId: 9 })
    ).endsWith(
      "See the run report: https://github.com/o/r/issues/3#issuecomment-9.",
    ),
  );
});

// A tracker that behaves like the real one: a comment whose body already contains the marker is reused.
function dedupingTracker(comments: Comment[]) {
  return {
    async postReviewComment({ marker, body }: CommentRequest) {
      const existing = findByMarker(comments, marker) as Comment | undefined;
      if (existing) return { id: existing.id };
      const created = { id: comments.length + 1, body };
      comments.push(created);
      return { id: created.id };
    },
  };
}

const unparsedState = {
  status: "needs-human",
  publication: { pullRequest: { number: 7, draft: true } },
};
const rawReview = [
  "Review done.",
  "```diff",
  "-old",
  "+new",
  "```",
  "````text",
  "four",
  "````",
  "<!-- software-factory-run-report:pilot-task -->",
  "</summary>",
].join("\n");
const unparsedArgs = (
  comments: Comment[],
  overrides: Partial<UnparsedArgs> = {},
): UnparsedArgs => ({
  publication: { tracker: dedupingTracker(comments) },
  task: { id: "issue-8" },
  state: unparsedState,
  reportTarget: {
    repo: "o/r",
    issue: 3,
    reporter: { publish: async () => ({ status: "published", commentId: 1 }) },
  },
  raw: rawReview,
  error: "Unexpected non-whitespace character after JSON at position 12",
  ...overrides,
});

test("an unparsed review is posted once and a second call with the same run adds nothing", async () => {
  const comments: Comment[] = [];
  assert.deepEqual(await postUnparsedReview(unparsedArgs(comments)), {
    status: "posted",
    commentId: 1,
  });
  assert.deepEqual(await postUnparsedReview(unparsedArgs(comments)), {
    status: "posted",
    commentId: 1,
  });
  assert.equal(comments.length, 1);
});

test("the unparsed review comment carries the label, the fenced raw text, the error and the report location", async () => {
  const comments: Comment[] = [];
  await postUnparsedReview(unparsedArgs(comments));
  const { body } = comments[0]!;
  assert.ok(body.startsWith(unparsedReviewMarker("issue-8")));
  assert.match(body, /unparsed model output/i);
  assert.ok(
    body.includes(
      "Unexpected non-whitespace character after JSON at position 12",
    ),
  );
  assert.match(body, /o\/r#3/);
  assert.ok(body.includes("+new"));
});

// Every factory marker opens with `<!--`, so output with no `<!--` cannot be found as any marker (present or future).
// Exhaustive over every sequence of up to four fragments: the pieces of an opener, an escaped opener, whitespace, and
// each marker form the factory writes.
test("neutralizeMarkers output never contains a comment opener, for any input built from marker-like fragments", () => {
  const fragments = [
    "<",
    "!",
    "-",
    "<!--",
    "<\\!--",
    "\n",
    runMarker("t"),
    reviewMarker("t"),
    checksFailedMarker("t"),
    reportMarker("t"),
    unparsedReviewMarker("t"),
    "<!-- software-factory-readiness:t -->",
  ];
  const inputs = [""];
  let layer = [""];
  for (let length = 1; length <= 4; length += 1) {
    layer = layer.flatMap((prefix) =>
      fragments.map((fragment) => prefix + fragment),
    );
    inputs.push(...layer);
  }
  for (const input of inputs)
    assert.doesNotMatch(
      neutralizeMarkers(input),
      /<!--/u,
      JSON.stringify(input),
    );
});

test("raw text holding factory markers reaches the unparsed review comment with no comment opener but its own marker's", async () => {
  const comments: Comment[] = [];
  await postUnparsedReview(
    unparsedArgs(comments, {
      task: { id: "other" },
      raw: `${runMarker("pilot-task")}\n${reportMarker("pilot-task")}\n<!<!----\n<!--software-factory-run:x-->`,
    }),
  );
  assert.ok(comments[0]!.body.startsWith(unparsedReviewMarker("other")));
  assert.doesNotMatch(
    comments[0]!.body.split("\n").slice(1).join("\n"),
    /<!--/,
  );
  assert.equal(
    findByMarker(comments, unparsedReviewMarker("pilot-task")),
    undefined,
  );
  assert.ok(
    comments[0]!.body.includes("software-factory-run-report:pilot-task"),
  );
});

test("the fence is longer than any backtick run in the raw text", async () => {
  for (const raw of [
    "```diff\n-a\n+b\n```",
    "````text\nx\n````",
    "`````\n```\n``````",
    "no backticks",
  ]) {
    const comments: Comment[] = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await postUnparsedReview(unparsedArgs(comments, { raw }));
    const lines = comments[0]!.body.split("\n");
    const open = lines.findIndex((line) => /^`{3,}[^`]*$/u.test(line));
    const fence = lines[open]!.match(/^`+/u)![0];
    const close = lines.findIndex(
      (line, index) => index > open && line === fence,
    );
    assert.ok(close > open, raw);
    assert.equal(lines.slice(open + 1, close).join("\n"), raw);
    const longest = Math.max(
      0,
      ...(raw.match(/`+/gu) ?? []).map((r) => r.length),
    );
    assert.ok(fence.length > longest, raw);
  }
});

test("an unparsed review is skipped without a publication or a pull request", async () => {
  for (const overrides of [
    { publication: undefined },
    { state: { status: "needs-human", publication: {} } },
  ]) {
    const comments: Comment[] = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const outcome = await postUnparsedReview(unparsedArgs(comments, overrides));
    assert.equal(outcome.status, "skipped");
    assert.deepEqual(comments, []);
  }
});

test("a failed write of the unparsed review comes back as a failed outcome", async () => {
  const outcome = await postUnparsedReview(
    unparsedArgs([], {
      publication: {
        tracker: {
          async postReviewComment() {
            throw new Error("boom");
          },
        },
      },
    }),
  );
  assert.deepEqual(outcome, { status: "failed", error: "boom" });
});
