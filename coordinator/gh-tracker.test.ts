// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createGhTracker } from "./gh.ts";
import { reportMarker } from "./report.ts";
import {
  notifyFinalChecksFailed,
  postUnparsedReview,
  reviewMarker,
  runMarker,
} from "./publication.ts";
import { fakeGh } from "./gh-fake.ts";

test("tracker comments: list, create and update use the issue comment API", async () => {
  const gh = fakeGh({
    "repos/o/r/issues/7/comments --paginate": [
      [{ id: 1, body: "a" }],
      [{ id: 2, body: "b" }],
    ],
    "--method POST repos/o/r/issues/7/comments": { id: 9 },
    "--method PATCH repos/o/r/issues/comments/9": { id: 9 },
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(
    (await tracker.listComments(7)).map((c) => c.id),
    [1, 2],
  );
  assert.deepEqual(await tracker.createComment(7, "hello"), { id: 9 });
  assert.deepEqual(JSON.parse(gh.calls.at(-1)!.input!), { body: "hello" });
  assert.deepEqual(await tracker.updateComment(7, 9, "refreshed"), { id: 9 });
  assert.deepEqual(JSON.parse(gh.calls.at(-1)!.input!), { body: "refreshed" });
});

test("tracker issues: close patches the issue as completed and returns its state", async () => {
  const gh = fakeGh({
    "--method PATCH repos/o/r/issues/7 --input -": { state: "closed" },
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(await tracker.closeIssue(7), { state: "closed" });
  assert.deepEqual(gh.calls[0]!.args, [
    "api",
    "--method",
    "PATCH",
    "repos/o/r/issues/7",
    "--input",
    "-",
  ]);
  assert.deepEqual(JSON.parse(gh.calls[0]!.input!), {
    state: "closed",
    state_reason: "completed",
  });
});

test("tracker issues: create posts title, body and labels as stdin and returns the number", async () => {
  const gh = fakeGh({
    "--method POST repos/o/r/issues --input -": {
      number: 41,
      html_url: "u41",
    },
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  const issue = {
    title: "$(bad) `title`",
    body: "@/etc/passwd\n`data`",
    labels: ["needs-triage"],
  };
  assert.deepEqual(await tracker.createIssue(issue), { number: 41 });
  // Nothing of the issue reaches the command line.
  assert.deepEqual(gh.calls[0]!.args, [
    "api",
    "--method",
    "POST",
    "repos/o/r/issues",
    "--input",
    "-",
  ]);
  assert.deepEqual(JSON.parse(gh.calls[0]!.input!), issue);
});

test("tracker issues: one author's issues are listed in every state and page, without pull requests", async () => {
  const gh = fakeGh({
    "repos/o/r/issues?creator=factory%5Bbot%5D&state=all&per_page=100 --paginate":
      [
        [{ number: 3, title: "closed one", body: "b3", state: "closed" }],
        [
          { number: 4, title: "a pull request", body: "b4", pull_request: {} },
          { number: 5, title: "bodiless", body: null },
        ],
      ],
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(await tracker.listIssuesCreatedBy("factory[bot]"), [
    { number: 3, title: "closed one", body: "b3" },
    { number: 5, title: "bodiless", body: null },
  ]);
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
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(
    await tracker.findPullRequest({ branch: "factory/t1", marker }),
    { number: 4, url: "u4", draft: false, state: "merged" },
  );
  // Closed and merged pull requests are searched too, so a retry can never create a duplicate.
  assert.equal(
    gh.calls.find((c) => c.args[0] === "pr" && c.args[1] === "list")!.args[
      gh.calls[0]!.args.indexOf("--state") + 1
    ],
    "all",
  );
  assert.equal(
    await tracker.findPullRequest({
      branch: "factory/t1",
      marker: "<!-- nope -->",
    }),
    null,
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

  assert.deepEqual(await tracker.markDraft({ pullRequest: created }), {
    ...created,
    draft: true,
  });
  assert.ok(gh.calls.at(-1)!.args.join(" ").startsWith("pr ready 12"));
  assert.ok(gh.calls.at(-1)!.args.includes("--undo"));
});

test("tracker PRs: closed-unmerged pull requests are returned as superseded, merged blocks, open wins", async () => {
  const marker = runMarker("t1");
  const entry = (number: number, state: string, body = `${marker}\nx`) => ({
    number,
    url: `u${number}`,
    isDraft: false,
    body,
    state,
    headRefOid: "h",
    baseRefName: "main",
    isCrossRepository: false,
  });
  const find = async (prs: ReturnType<typeof entry>[], recovery?: boolean) => {
    const tracker = createGhTracker({
      secrets: () => [],
      repo: "o/r",
      gh: fakeGh({ "pr list": prs }),
    });
    return tracker.findPullRequest({
      branch: "factory/t1",
      marker,
      ...(recovery ? { recovery } : {}),
    });
  };
  const two = [entry(956, "CLOSED"), entry(962, "CLOSED")];
  await Promise.all(
    [false, true].map(async (recovery) => {
      assert.deepEqual(
        (await find([entry(956, "CLOSED")], recovery))?.superseded,
        [{ number: 956, url: "u956" }],
      );
      const multiple = await find(two, recovery);
      assert.equal(multiple?.state, "closed");
      assert.deepEqual(multiple?.superseded, [
        { number: 956, url: "u956" },
        { number: 962, url: "u962" },
      ]);
      const merged = await find([...two, entry(7, "MERGED")], recovery);
      assert.equal(merged?.number, 7);
      assert.equal(merged?.state, "merged");
    }),
  );
  const handOpened = entry(962, "CLOSED", "opened by hand");
  await Promise.all(
    [false, true].map(async (recovery) => {
      const mixed = await find([entry(956, "CLOSED"), handOpened], recovery);
      assert.deepEqual(mixed?.superseded, [
        { number: 956, url: "u956" },
        { number: 962, url: "u962" },
      ]);
      const unmarkedOnly = await find([handOpened], recovery);
      assert.equal(unmarkedOnly?.state, "closed");
      assert.deepEqual(unmarkedOnly?.superseded, [
        { number: 962, url: "u962" },
      ]);
    }),
  );
  await assert.rejects(
    find([entry(956, "CLOSED"), handOpened, entry(3, "MERGED", "other")], true),
    /conflicting pull request/,
  );
  await assert.rejects(
    find([handOpened, entry(3, "OPEN", "other")], true),
    /conflicting pull request/,
  );
  const open = await find([...two, entry(9, "OPEN")]);
  assert.equal(open?.number, 9);
  assert.equal(open?.state, "open");
  assert.equal(open?.superseded, undefined);
  await assert.rejects(
    find([entry(956, "CLOSED"), entry(3, "OPEN", "other")], true),
    /conflicting pull request/,
  );
});

test("tracker edits only the PR body through gh pr edit", async () => {
  const gh = fakeGh({ "pr edit": "" });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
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
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(
    await tracker.postReviewComment({
      pullRequest: { number: 12 },
      marker: "<!-- m -->",
      body: "<!-- m -->\nx",
    }),
    { id: 6, bodyPresent: true },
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
    tracker: createGhTracker({ secrets: () => [], repo: "o/r", gh }),
  };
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
    1,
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
        tracker: createGhTracker({ secrets: () => [], repo: "o/r", gh }),
      },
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

// Entries of these fakes are written by an owner, whose text is trusted.
const owner = { author_association: "OWNER" };

test("tracker discussion: issue comments, not its body, and PR comments/reviews, factory markers excluded", async () => {
  const gh = fakeGh({
    "repos/o/r/issues/7/comments": [
      [
        { user: { login: "bob" }, ...owner, body: "use X" },
        {
          user: { login: "me" },
          ...owner,
          body: `${reportMarker("t")} report`,
        },
      ],
    ],
    "repos/o/r/issues/7": {
      user: { login: "alice" },
      ...owner,
      body: "issue body",
    },
    "issues/12/comments": [
      [{ user: { login: "carol" }, ...owner, body: "pr talk" }],
    ],
    "pulls/12/comments": [
      [{ user: { login: "dave" }, ...owner, body: "inline", path: "a.js" }],
    ],
    "pulls/12/reviews": [
      [
        {
          user: { login: "erin" },
          ...owner,
          body: "needs work",
          state: "CHANGES_REQUESTED",
        },
        { user: { login: "f" }, ...owner, body: "", state: "APPROVED" },
      ],
    ],
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(
    await tracker.readDiscussion({ issue: 7, pullRequest: { number: 12 } }),
    [
      "issue #7 comment (bob): use X",
      "pull request #12 comment (carol): pr talk",
      "pull request #12 inline comment (dave) on a.js: inline",
      "pull request #12 review CHANGES_REQUESTED (erin): needs work",
    ],
  );
});

test("tracker lock: an unlocked conversation is locked with no reason, and a locked one is left alone", async () => {
  const gh = fakeGh({
    "--method PUT repos/o/r/issues/7/lock": "",
    "repos/o/r/issues/7": { number: 7, locked: false },
    "repos/o/r/issues/8": { number: 8, locked: true },
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.equal(await tracker.lockConversation({ number: 7 }), "locked");
  const put = gh.calls.find((call) => call.args.includes("PUT"));
  assert.deepEqual(put?.args.slice(0, 4), [
    "api",
    "--method",
    "PUT",
    "repos/o/r/issues/7/lock",
  ]);
  assert.deepEqual(JSON.parse(put!.input!), {});
  const before = gh.calls.length;
  assert.equal(await tracker.lockConversation({ number: 8 }), "already-locked");
  assert.deepEqual(
    gh.calls.slice(before).map((call) => call.args.join(" ")),
    ["api repos/o/r/issues/8"],
  );
});

test("tracker lock: a failed lock throws, naming no secret", async () => {
  const gh = fakeGh({
    "--method PUT": new Error("HTTP 403 token-secret"),
    "repos/o/r/issues/7": { number: 7, locked: false },
  });
  const tracker = createGhTracker({
    secrets: () => ["token-secret"],
    repo: "o/r",
    gh,
  });
  await assert.rejects(
    tracker.lockConversation({ number: 7 }),
    (error: Error) =>
      /HTTP 403/u.test(error.message) &&
      !error.message.includes("token-secret"),
  );
});

test("tracker lock: a failure redacts a token-shaped string outside the secret list", async () => {
  const gh = fakeGh({
    "--method PUT": new Error(
      "HTTP 403 ghs_abcdefghij0123456789-tail.more_part",
    ),
    "repos/o/r/issues/7": { number: 7, locked: false },
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  await assert.rejects(
    tracker.lockConversation({ number: 7 }),
    (error: Error) =>
      /HTTP 403 \[REDACTED\]$/u.test(error.message) &&
      !error.message.includes("ghs_"),
  );
});

// A failing lock call whose error carries the session secret everywhere an error can: message, stack and cause.
async function lockFailure(secret: string) {
  const failure = new Error(`HTTP 403 ${secret}`, {
    cause: new Error(`inner ${secret}`),
  });
  // Materialise the stacks with the original text, as a thrown error's are.
  void failure.stack;
  void (failure.cause as Error).stack;
  const gh = fakeGh({
    "--method PUT": failure,
    "repos/o/r/issues/7": { number: 7, locked: false },
  });
  const tracker = createGhTracker({ secrets: () => [secret], repo: "o/r", gh });
  return tracker.lockConversation({ number: 7 }).then(
    () => assert.fail("expected the lock to fail"),
    (error: unknown) => error as Error,
  );
}

test("tracker label path: a session secret of no recognisable shape is redacted from the message", async () => {
  const error = await lockFailure("hunter2-not-a-token-shape");
  assert.ok(!error.message.includes("hunter2-not-a-token-shape"));
  assert.ok(error.message.includes("[REDACTED]"));
});

test("tracker label path: the session secret is redacted from the stack", async () => {
  const error = await lockFailure("hunter2-not-a-token-shape");
  assert.ok(!error.stack?.includes("hunter2-not-a-token-shape"));
  assert.ok(error.stack?.includes("[REDACTED]"));
});

test("tracker label path: the session secret is redacted from an Error cause", async () => {
  const cause = (await lockFailure("hunter2-not-a-token-shape")).cause as Error;
  assert.equal(cause.message, "inner [REDACTED]");
  assert.ok(!cause.stack?.includes("hunter2-not-a-token-shape"));
});

test("tracker discussion: with no comment the issue body is not repeated, and an untrusted body is still reported", async (t) => {
  const gh = fakeGh({
    "repos/o/r/issues/7/comments": [[]],
    "repos/o/r/issues/7": {
      user: { login: "mallory" },
      author_association: "NONE",
      body: "untrusted body",
    },
  });
  const errors: string[] = [];
  t.mock.method(console, "error", (...line: unknown[]) => {
    errors.push(line.join(" "));
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  assert.deepEqual(await tracker.readDiscussion({ issue: 7 }), []);
  assert.deepEqual(errors, [
    "Dropped 1 comment from untrusted authors on issue #7: mallory (1)",
  ]);
  const trusted = fakeGh({
    "repos/o/r/issues/8/comments": [[]],
    "repos/o/r/issues/8": {
      user: { login: "alice" },
      ...owner,
      body: "trusted body",
    },
  });
  assert.deepEqual(
    await createGhTracker({
      secrets: () => [],
      repo: "o/r",
      gh: trusted,
    }).readDiscussion({ issue: 8 }),
    [],
  );
});
