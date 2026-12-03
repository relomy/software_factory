// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createGhTracker } from "./gh.mjs";
import { reportMarker } from "./report.mjs";
import {
  notifyFinalChecksFailed,
  postUnparsedReview,
  reviewMarker,
  runMarker,
} from "./publication.ts";
import { fakeGh } from "./gh-fake.ts";

// The tracker as the review-comment helpers take it. Their pull request type allows a missing number, which the real
// tracker's does not.
type ReviewPublication = Parameters<
  typeof notifyFinalChecksFailed
>[0]["publication"];

test("tracker comments: list, create and update use the issue comment API", async () => {
  const gh = fakeGh({
    "repos/o/r/issues/7/comments --paginate": [
      [{ id: 1, body: "a" }],
      [{ id: 2, body: "b" }],
    ],
    "--method POST repos/o/r/issues/7/comments": { id: 9 },
    "--method PATCH repos/o/r/issues/comments/9": { id: 9 },
  });
  const tracker = createGhTracker({ repo: "o/r", gh });
  assert.deepEqual(
    (await tracker.listComments(7)).map((c) => c.id),
    [1, 2]
  );
  assert.deepEqual(await tracker.createComment(7, "hello"), { id: 9 });
  assert.deepEqual(JSON.parse(gh.calls.at(-1)!.input!), { body: "hello" });
  assert.deepEqual(await tracker.updateComment(7, 9, "refreshed"), { id: 9 });
  assert.deepEqual(JSON.parse(gh.calls.at(-1)!.input!), { body: "refreshed" });
});

test("tracker PRs: create draft, find by marker, comment deduped by marker, mark ready", async () => {
  const marker = runMarker("t1");
  const gh = fakeGh({
    "pr list": [
      { number: 3, url: "u3", isDraft: true, body: "other", state: "OPEN" },
      {
        number: 4,
        url: "u4",
        isDraft: false,
        body: `${marker}\nx`,
        state: "MERGED",
      },
    ],
    "pr create": "https://github.com/o/r/pull/12\n",
    "issues/12/comments --paginate": [
      [{ id: 5, body: `${reviewMarker("t1")} done` }],
    ],
    "pr ready": "",
  });
  const tracker = createGhTracker({ repo: "o/r", gh });
  assert.deepEqual(
    await tracker.findPullRequest({ branch: "factory/t1", marker }),
    { number: 4, url: "u4", draft: false, state: "merged" }
  );
  // Closed and merged pull requests are searched too, so a retry can never create a duplicate.
  assert.equal(
    gh.calls.find((c) => c.args[0] === "pr" && c.args[1] === "list")!.args[
      gh.calls[0]!.args.indexOf("--state") + 1
    ],
    "all"
  );
  assert.equal(
    await tracker.findPullRequest({
      branch: "factory/t1",
      marker: "<!-- nope -->",
    }),
    null
  );

  const created = await tracker.createDraftPullRequest({
    branch: "factory/t1",
    base: "main",
    title: "T",
    body: "B",
  });
  assert.deepEqual(created, {
    number: 12,
    url: "https://github.com/o/r/pull/12",
    draft: true,
  });
  const create = gh.calls.find((c) => c.args.includes("create"))!;
  assert.ok(create.args.includes("--draft"));
  assert.equal(create.args[create.args.indexOf("--base") + 1], "main");
  assert.equal(create.input, "B");

  const deduped = await tracker.postReviewComment({
    pullRequest: created,
    marker: reviewMarker("t1"),
    body: "b",
  });
  assert.deepEqual(deduped, { id: 5, bodyPresent: false });
  assert.ok(!gh.calls.some((c) => c.args.includes("POST")));

  assert.deepEqual(await tracker.markReady({ pullRequest: created }), {
    ...created,
    draft: false,
  });
  assert.ok(gh.calls.at(-1)!.args.join(" ").startsWith("pr ready 12"));
});

test("tracker edits only the PR body through gh pr edit", async () => {
  const gh = fakeGh({ "pr edit": "" });
  const tracker = createGhTracker({ repo: "o/r", gh });
  await tracker.updatePullRequest({
    pullRequest: { number: 12 },
    body: "## Summary\ncontent",
  });
  assert.deepEqual(gh.calls[0]!.args, [
    "pr",
    "edit",
    "12",
    "--repo",
    "o/r",
    "--body-file",
    "-",
  ]);
  assert.equal(gh.calls[0]!.input, "## Summary\ncontent");
});

test("tracker review comment is posted when its marker is absent", async () => {
  const gh = fakeGh({
    "issues/12/comments --paginate": [[{ id: 5, body: "unrelated" }]],
    "--method POST repos/o/r/issues/12/comments": { id: 6 },
  });
  const tracker = createGhTracker({ repo: "o/r", gh });
  assert.deepEqual(
    await tracker.postReviewComment({
      pullRequest: { number: 12 },
      marker: "<!-- m -->",
      body: "<!-- m -->\nx",
    }),
    { id: 6, bodyPresent: true }
  );
});

test("a repeated final-checks notice leaves one comment through the real tracker", async () => {
  const comments = [{ id: 1, body: "unrelated" }];
  const gh = fakeGh({
    "issues/12/comments --paginate": () => [comments],
    "--method POST repos/o/r/issues/12/comments": (_args, { input }) => {
      const created = {
        id: comments.length + 1,
        body: (JSON.parse as (text: string) => { body: string })(input!).body,
      };
      comments.push(created);
      return created;
    },
  });
  const publication = {
    tracker: createGhTracker({ repo: "o/r", gh }),
  } as ReviewPublication;
  const state = {
    status: "checks-failed",
    failedStage: "final-checks",
    publication: { pullRequest: { number: 12, draft: true } },
  };
  const notify = () =>
    notifyFinalChecksFailed({ publication, task: { id: "t1" }, state });
  assert.deepEqual(await notify(), { status: "posted", commentId: 2 });
  assert.deepEqual(await notify(), { status: "posted", commentId: 2 });
  assert.equal(
    comments.filter((c) => c.body.includes("checks-failed:t1")).length,
    1
  );
  assert.equal(gh.calls.filter((c) => c.args.includes("POST")).length, 1);
});

test("a repeated unparsed review leaves one comment through the real tracker, posted as request data", async () => {
  const comments: { id: number; body: string }[] = [];
  const gh = fakeGh({
    "issues/12/comments --paginate": () => [comments],
    "--method POST repos/o/r/issues/12/comments": (_args, { input }) => {
      const created = {
        id: comments.length + 1,
        body: (JSON.parse as (text: string) => { body: string })(input!).body,
      };
      comments.push(created);
      return created;
    },
  });
  const post = () =>
    postUnparsedReview({
      publication: {
        tracker: createGhTracker({ repo: "o/r", gh }),
      } as ReviewPublication,
      task: { id: "t1" },
      state: { publication: { pullRequest: { number: 12, draft: true } } },
      raw: "$(touch x) `id` ```diff\n<!-- software-factory-run-report:t1 -->",
      error: "bad json",
    });
  assert.deepEqual(await post(), { status: "posted", commentId: 1 });
  assert.deepEqual(await post(), { status: "posted", commentId: 1 });
  assert.equal(gh.calls.filter((c) => c.args.includes("POST")).length, 1);
  assert.ok(comments[0]!.body.includes("$(touch x)"));
  assert.equal(comments.length, 1);
});

test("tracker discussion: issue body+comments and PR comments/reviews, factory markers excluded", async () => {
  const gh = fakeGh({
    "repos/o/r/issues/7/comments": [
      [
        { user: { login: "bob" }, body: "use X" },
        { user: { login: "me" }, body: `${reportMarker("t")} report` },
      ],
    ],
    "repos/o/r/issues/7": { user: { login: "alice" }, body: "issue body" },
    "issues/12/comments": [[{ user: { login: "carol" }, body: "pr talk" }]],
    "pulls/12/comments": [
      [{ user: { login: "dave" }, body: "inline", path: "a.js" }],
    ],
    "pulls/12/reviews": [
      [
        {
          user: { login: "erin" },
          body: "needs work",
          state: "CHANGES_REQUESTED",
        },
        { user: { login: "f" }, body: "", state: "APPROVED" },
      ],
    ],
  });
  const tracker = createGhTracker({ repo: "o/r", gh });
  assert.deepEqual(
    await tracker.readDiscussion({ issue: 7, pullRequest: { number: 12 } }),
    [
      "issue #7 (alice): issue body",
      "issue #7 comment (bob): use X",
      "pull request #12 comment (carol): pr talk",
      "pull request #12 inline comment (dave) on a.js: inline",
      "pull request #12 review CHANGES_REQUESTED (erin): needs work",
    ]
  );
});
