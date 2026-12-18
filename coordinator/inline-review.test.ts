import assert from "node:assert/strict";
import test from "node:test";
import { createGhTracker } from "./gh.ts";
import { fakeGh } from "./gh-fake.ts";
import { completeReview } from "./publication.ts";
import { neutralizeMarkers } from "./markers.ts";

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

// A review completion over a fake gh whose posted reviews are recorded.
async function complete(
  findings: unknown[],
  {
    reviews = [] as unknown[],
    head = "abc",
    taskId = "run",
    failPost = undefined as Error | undefined,
  } = {},
) {
  const gh = fakeGh({
    "pulls/7/files --paginate": [FILES],
    "pulls/7/reviews --paginate": [reviews],
    "--method POST repos/o/r/pulls/7/reviews": () => {
      if (failPost) return failPost;
      return { id: 5 };
    },
    "issues/7/comments --paginate": [[]],
    "--method POST repos/o/r/issues/7/comments": { id: 9 },
    "pr ready": "",
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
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
      "HTTP 403 at /Users/me/secret/dir with ghp_abc123 <!-- software-factory-evil -->",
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
  assert.doesNotMatch(line[0]!, /Users|ghp_|<!--/);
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
