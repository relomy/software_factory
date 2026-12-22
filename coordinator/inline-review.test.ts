import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { createGhTracker } from "./gh.ts";
import { fakeGh } from "./gh-fake.ts";
import { completeReview } from "./publication.ts";
import { neutralizeMarkers } from "./markers.ts";
import type { Gh } from "./cli-dependencies.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

const PATCH = [
  "@@ -1,3 +1,4 @@",
  " context one",
  "-deleted",
  "+added two",
  "+added three",
  " context four",
  "@@ -20,2 +21,2 @@",
  " context 21",
  "\\ No newline at end of file",
  "+added 22",
].join("\n");

const FILES = [
  { filename: "src/a.ts", patch: PATCH },
  { filename: "bin/blob.png" },
];

test("the diff-lines read gathers every page of recorded files JSON, and a file without a patch has no lines", async () => {
  const gh = fakeGh({
    "repos/o/r/pulls/7/files --paginate": [[FILES[0]], [FILES[1]]],
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  const lines = await tracker.readPullRequestDiffLines({
    pullRequest: { number: 7 },
  });
  assert.deepEqual([...lines.get("src/a.ts")!], [1, 2, 3, 4, 21, 22]);
  assert.equal(lines.get("bin/blob.png")!.size, 0);
});

test("posting the inline review skips one whose marker a review by the App already carries", async () => {
  const marker = "<!-- software-factory-inline-review:run:abc -->";
  const gh = fakeGh({
    "repos/o/r/pulls/7/reviews --paginate": [
      [{ body: `${marker}\nx`, user: { login: "app[bot]" } }],
    ],
    "--method POST repos/o/r/pulls/7/reviews": { id: 5 },
  });
  const tracker = createGhTracker({
    secrets: () => [],
    repo: "o/r",
    gh,
    trust: { appLogin: "app[bot]" },
  });
  const request = {
    pullRequest: { number: 7 },
    commit: "abc",
    body: marker,
    comments: [],
  };
  assert.deepEqual(await tracker.postInlineReview({ ...request, marker }), {
    posted: false,
  });
  const other = "<!-- software-factory-inline-review:run2:abc -->";
  assert.deepEqual(
    await tracker.postInlineReview({ ...request, marker: other }),
    { posted: true, id: 5 },
  );
});

test("a review carrying the marker by someone other than the App does not suppress the inline review", async () => {
  const marker = "<!-- software-factory-inline-review:run:abc -->";
  const gh = fakeGh({
    "repos/o/r/pulls/7/reviews --paginate": [
      [{ body: marker, user: { login: "stranger" } }],
    ],
    "--method POST repos/o/r/pulls/7/reviews": { id: 6 },
  });
  const tracker = createGhTracker({
    secrets: () => [],
    repo: "o/r",
    gh,
    trust: { appLogin: "app[bot]" },
  });
  assert.deepEqual(
    await tracker.postInlineReview({
      pullRequest: { number: 7 },
      commit: "abc",
      marker,
      body: marker,
      comments: [],
    }),
    { posted: true, id: 6 },
  );
});

type Finding = Parameters<typeof completeReview>[0]["state"]["reviewFindings"];

function finding(over: Record<string, unknown>) {
  return {
    axis: "spec",
    title: "T",
    path: "src/a.ts",
    line: 2,
    body: "B",
    severity: "required",
    disposition: "unresolved",
    ...over,
  };
}

type FailOn = "POST" | "files" | "reviews";
// Typed, so `complete` accepts only a call it can fail.
const DEFAULT_FAIL_ON: FailOn = "POST";

// A review completion over a fake gh whose posted reviews are recorded.
async function complete(
  findings: unknown[],
  {
    reviews = [] as unknown[],
    head = "abc",
    taskId = "run",
    failPost = undefined as Error | undefined,
    // The `gh` the tracker calls: the fake itself, or a writer session's guarded runner over it.
    through = undefined as ((gh: Gh) => Promise<Gh>) | undefined,
    failOn = DEFAULT_FAIL_ON,
    // The files a pull request review's fix commits changed.
    fixedPaths = undefined as string[] | undefined,
  } = {},
) {
  // Behind a writer session the session is the guard and never forwards an operation label, so the fake underneath
  // keeps answering; otherwise the fake stops after a failure as the session does.
  const gh = fakeGh(
    {
      "pulls/7/files --paginate": () =>
        failPost && failOn === "files" ? failPost : [FILES],
      "pulls/7/reviews --paginate": () =>
        failPost && failOn === "reviews" ? failPost : [reviews],
      "--method POST repos/o/r/pulls/7/reviews": () =>
        failPost && failOn === "POST" ? failPost : { id: 5 },
      "issues/7/comments --paginate": [[]],
      "--method POST repos/o/r/issues/7/comments": { id: 9 },
      "pr ready": "",
    },
    { keepsGoingAfterFailure: through !== undefined },
  );
  const tracker = createGhTracker({
    secrets: () => [],
    repo: "o/r",
    gh: through ? await through(gh) : gh,
  });
  const pullRequest = { number: 7, url: "u", draft: true };
  const publication = {
    tracker,
    base: "main",
    git: {
      async changedFiles() {
        return [];
      },
      async remoteBranchSha() {
        return head;
      },
    },
  };
  const state = {
    currentHead: head,
    startingCommit: "base",
    pullRequestReview: {
      targetBranch: "main",
      mergeBase: "base",
      head,
      factoryOwned: false,
    },
    publication: { branch: "b", commit: head, pullRequest },
    reviewFindings: findings as Finding,
    ...(fixedPaths ? { reviewFixedPaths: fixedPaths } : {}),
    events: [],
  };
  const result = await completeReview({
    publication: publication as never,
    task: { id: taskId },
    state: state as never,
  });
  return { gh, result };
}

interface PostedReview {
  commit_id: string;
  event: string;
  body: string;
  comments: { path: string; line: number; side: string; body: string }[];
}

function postedReview(gh: ReturnType<typeof fakeGh>): PostedReview | undefined {
  const call = gh.calls.find((c) =>
    c.args.join(" ").includes("--method POST repos/o/r/pulls/7/reviews"),
  );
  return call ? (JSON.parse(call.input!) as PostedReview) : undefined;
}

test("an open finding inside the diff becomes one inline comment at the head; the rest stay in the verdict", async () => {
  const { gh, result } = await complete([
    finding({ line: 2 }),
    finding({
      line: 3,
      disposition: "declined",
      title: "<!-- software-factory-x -->",
    }),
    finding({ line: 4, disposition: "fixed" }),
    finding({ line: null }),
    finding({ line: 9 }),
    finding({ path: "other.ts" }),
    finding({ path: "bin/blob.png", line: 1 }),
  ]);
  const review = postedReview(gh)!;
  assert.equal(review.commit_id, "abc");
  assert.equal(review.event, "COMMENT");
  assert.deepEqual(
    review.comments.map((c: { path: string; line: number; side: string }) => [
      c.path,
      c.line,
      c.side,
    ]),
    [
      ["src/a.ts", 2, "RIGHT"],
      ["src/a.ts", 3, "RIGHT"],
    ],
  );
  for (const comment of review.comments) {
    assert.ok(comment.body.startsWith("<!-- software-factory-"));
    assert.equal(comment.body.match(/<!--/gu)!.length, 1);
  }
  assert.ok(
    review.comments[1]!.body.includes(
      neutralizeMarkers("<!-- software-factory-x -->"),
    ),
  );
  assert.match(review.body, /software-factory-inline-review:run:abc/);
  assert.equal(result.review.inline.status, "posted");
});

test("with no finding to post, no review is created", async () => {
  const { gh } = await complete([
    finding({ line: null }),
    finding({ disposition: "fixed" }),
  ]);
  assert.equal(postedReview(gh), undefined);
});

test("the same run at the same head posts no second review; another run or another head does", async () => {
  const marker = "<!-- software-factory-inline-review:run:abc -->";
  const reviews = [{ body: marker, user: { login: "anyone" } }];
  assert.equal(
    postedReview((await complete([finding({})], { reviews })).gh),
    undefined,
  );
  assert.ok(
    postedReview(
      (await complete([finding({})], { reviews, taskId: "run2" })).gh,
    ),
  );
  assert.ok(
    postedReview((await complete([finding({})], { reviews, head: "def" })).gh),
  );
});

test("a refused inline post is one line in the verdict, with no path or token, and the run goes on", async () => {
  const { gh, result } = await complete([finding({})], {
    failPost: new Error(
      "HTTP 403 at /Users/me/secret/dir with ghp_abc123 <!-- software-factory-evil --> spawn /usr/local/bin/gh '/srv/work' (~/x) on repos/o/r/pulls/7 see https://docs.github.com/rest",
    ),
  });
  const verdict = gh.calls.find((c) =>
    c.args.join(" ").includes("--method POST repos/o/r/issues/7/comments"),
  )!;
  const { body } = JSON.parse(verdict.input!) as { body: string };
  const line = body
    .split("\n")
    .filter((l: string) => l.startsWith("Inline comments not posted: "));
  assert.equal(line.length, 1);
  assert.match(line[0]!, /HTTP 403/);
  assert.doesNotMatch(line[0]!, /Users|usr|srv|~|ghp_|<!--/);
  assert.match(
    line[0]!,
    /repos\/o\/r\/pulls\/7 see https:\/\/docs\.github\.com\/rest/,
  );
  assert.equal(result.review.inline.status, "failed");
});

test("an inline comment and the inline review body, read back as the App's own, are absent from the next discussion", async () => {
  const app = { login: "app[bot]", type: "Bot" };
  const { gh } = await complete([finding({})]);
  const posted = postedReview(gh)!;
  const reader = createGhTracker({
    secrets: () => [],
    repo: "o/r",
    trust: { appLogin: "app[bot]" },
    gh: fakeGh({
      "repos/o/r/issues/7/comments --paginate": [[]],
      "repos/o/r/pulls/7/comments --paginate": [
        [
          ...posted.comments.map((c: { path: string; body: string }) => ({
            path: c.path,
            body: c.body,
            user: app,
          })),
          { path: "src/a.ts", body: "human note", user: app },
        ],
      ],
      "repos/o/r/pulls/7/reviews --paginate": [
        [{ body: posted.body, state: "COMMENTED", user: app }],
      ],
    }),
  });
  const lines = await reader.readDiscussion({ pullRequest: { number: 7 } });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /human note/);
});

// The unattended session stops all GitHub access on a failed call, so the verdict after a failed inline call needs it open.
for (const [failOn, status] of [
  ["POST", 403],
  ["POST", 404],
  ["POST", 422],
  ["POST", 502],
  ["files", 403],
  ["reviews", 403],
] as const)
  test(`under the App session, an inline ${failOn} call failing with HTTP ${status} still lets the verdict post`, () =>
    fixture(async ({ fetch, args, state }) => {
      const { gh, result } = await complete([finding({})], {
        failOn,
        failPost: Object.assign(new Error(`gh: HTTP ${status}`), {
          status,
          exitCode: 1,
        }),
        through: async (inner) =>
          (
            await unattendedWriterAccess(args, {
              stateDirectory: state,
              fetch,
              gh: inner,
              wait: async () => {},
            })
          ).gh,
      });
      const verdict = gh.calls.find((c) =>
        c.args.join(" ").includes("--method POST repos/o/r/issues/7/comments"),
      );
      assert.match(
        (JSON.parse(verdict!.input!) as { body: string }).body,
        new RegExp(`Inline comments not posted: .*HTTP status ${status}`, "u"),
      );
      assert.equal(result.review.inline.status, "failed");
    }));

test("under the App session, an inline post rejected for its credential (HTTP 401) still stops GitHub access", () =>
  fixture(async ({ fetch, args, state }) => {
    await assert.rejects(
      complete([finding({})], {
        failPost: Object.assign(new Error("gh: HTTP 401"), {
          status: 401,
          exitCode: 1,
        }),
        through: async (inner) =>
          (
            await unattendedWriterAccess(args, {
              stateDirectory: state,
              fetch,
              gh: inner,
            })
          ).gh,
      }),
      /Unattended GitHub access stopped after HTTP status 401/u,
    );
  }));

test("a pull request review's unresolved finding on a file its fix commits changed stays in the summary, and one on an untouched file is posted", async () => {
  const { gh, result } = await complete(
    [finding({ line: 2 }), finding({ path: "src/b.ts", line: 2 })],
    { fixedPaths: ["src/a.ts"] },
  );
  // Only src/a.ts is in the fake diff, and its finding is held back: nothing is left to post.
  assert.equal(postedReview(gh), undefined);
  assert.equal(result.review.inline.status, "none");
});

const suspicion = (over: Record<string, unknown>) =>
  finding({
    confirmed: false,
    severity: "optional",
    reason: "Not confirmed by the review, so it was not fixed.",
    ...over,
  });

test("a suspicion the settle turn ruled out is not posted inline, and one it did not rule out still is", async () => {
  const { gh } = await complete([
    suspicion({
      line: 2,
      title: "Ruled",
      settle: { status: "ruled-out", reason: "Guarded at a.ts:3." },
    }),
    suspicion({
      line: 3,
      title: "Blocked",
      settle: { status: "blocked", reason: "No network." },
    }),
    suspicion({ line: 4, title: "Never asked" }),
  ]);
  assert.deepEqual(
    postedReview(gh)!.comments.map((c) => c.line),
    [3, 4],
  );
});

test("a blocked suspicion's inline comment gives the settle turn's reason, an unanswered one says so, and an unsettled one keeps its own", async () => {
  const { gh } = await complete([
    suspicion({
      line: 2,
      title: "Blocked",
      settle: { status: "blocked", reason: "The test needs a live token." },
    }),
    suspicion({ line: 3, title: "Silent", settle: { status: "unanswered" } }),
    suspicion({ line: 4, title: "Never asked" }),
  ]);
  const [blocked, silent, never] = postedReview(gh)!.comments.map(
    (c) => c.body,
  );
  assert.match(
    blocked!,
    /Reason: Could not settle: The test needs a live token\./u,
  );
  assert.match(silent!, /Reason: The settle turn gave no answer\./u);
  for (const body of [blocked!, silent!])
    assert.doesNotMatch(body, /Not confirmed by the review/u);
  assert.match(never!, /Reason: Not confirmed by the review/u);
});
