// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createGhRunner,
  createGhTracker,
  createGhWriters,
  createImplementationWriters,
  resolveWriterIdentity,
} from "./gh.mjs";
import { reportMarker } from "./report.mjs";
import {
  notifyFinalChecksFailed,
  postUnparsedReview,
  reviewMarker,
  runMarker,
} from "./publication.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

test("a cancelled coordinator stops a GitHub command through its abort signal", async () => {
  const controller = new AbortController();
  controller.abort();
  const gh = createGhRunner({ command: process.execPath });
  await assert.rejects(gh(["-e", ""], { signal: controller.signal }), {
    name: "AbortError",
  });
});

test("a GitHub command does not inherit Langfuse variables", async () => {
  const names = [
    "LANGFUSE_SECRET_KEY",
    "LANGFUSE_PUBLIC_KEY",
    "LANGFUSE_ENABLED",
  ];
  const saved = Object.fromEntries(
    names.map((name) => [name, process.env[name]])
  );
  for (const name of names) process.env[name] = "synthetic-value";
  try {
    const gh = createGhRunner({ command: process.execPath });
    const out = await gh([
      "-e",
      "process.stdout.write(Object.keys(process.env).filter((k) => k.startsWith('LANGFUSE_')).join(','))",
    ]);
    assert.equal(out, "");
  } finally {
    for (const name of names)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  }
});

// Fake gh: a command runner `(args, { env, input }) -> stdout`. No real gh, no network.
function fakeGh(handlers = {}) {
  const calls = [];
  const gh = async (args, options = {}) => {
    calls.push({ args, env: options.env, input: options.input });
    const key = args.join(" ");
    for (const [pattern, reply] of Object.entries(handlers)) {
      if (key.includes(pattern)) {
        const value =
          typeof reply === "function" ? reply(args, options) : reply;
        if (value instanceof Error) throw value;
        return typeof value === "string" ? value : JSON.stringify(value);
      }
    }
    throw new Error(`unexpected gh call: ${key}`);
  };
  gh.calls = calls;
  return gh;
}

test("writer identity: explicit credential is recorded, with the gh login when resolvable", async () => {
  const gh = fakeGh({ "api user": "svc-bot\n" });
  const identity = await resolveWriterIdentity({ credential: "tok", gh });
  assert.deepEqual(identity, { mode: "explicit-credential", login: "svc-bot" });
  assert.equal(gh.calls[0].env.GH_TOKEN, "tok");
});

test("writer identity: no credential falls back to the current gh login, visibly", async () => {
  const gh = fakeGh({ "api user": "alewando\n" });
  assert.deepEqual(await resolveWriterIdentity({ gh }), {
    mode: "gh-fallback",
    login: "alewando",
  });
  assert.equal(gh.calls[0].env?.GH_TOKEN, undefined);
});

test("writer identity: unresolvable login is null, not an error", async () => {
  const gh = fakeGh({ "api user": new Error("not logged in") });
  assert.deepEqual(await resolveWriterIdentity({ credential: "  ", gh }), {
    mode: "gh-fallback",
    login: null,
  });
  assert.deepEqual(
    await resolveWriterIdentity({ credential: { token: "t" }, gh }),
    { mode: "explicit-credential", login: null }
  );
});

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
  assert.deepEqual(JSON.parse(gh.calls.at(-1).input), { body: "hello" });
  assert.deepEqual(await tracker.updateComment(7, 9, "refreshed"), { id: 9 });
  assert.deepEqual(JSON.parse(gh.calls.at(-1).input), { body: "refreshed" });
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
    gh.calls.find((c) => c.args[0] === "pr" && c.args[1] === "list").args[
      gh.calls[0].args.indexOf("--state") + 1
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
  const create = gh.calls.find((c) => c.args.includes("create"));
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
  assert.ok(gh.calls.at(-1).args.join(" ").startsWith("pr ready 12"));
});

test("tracker edits only the PR body through gh pr edit", async () => {
  const gh = fakeGh({ "pr edit": "" });
  const tracker = createGhTracker({ repo: "o/r", gh });
  await tracker.updatePullRequest({
    pullRequest: { number: 12 },
    body: "## Summary\ncontent",
  });
  assert.deepEqual(gh.calls[0].args, [
    "pr",
    "edit",
    "12",
    "--repo",
    "o/r",
    "--body-file",
    "-",
  ]);
  assert.equal(gh.calls[0].input, "## Summary\ncontent");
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
      const created = { id: comments.length + 1, body: JSON.parse(input).body };
      comments.push(created);
      return created;
    },
  });
  const publication = { tracker: createGhTracker({ repo: "o/r", gh }) };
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
  const comments = [];
  const gh = fakeGh({
    "issues/12/comments --paginate": () => [comments],
    "--method POST repos/o/r/issues/12/comments": (_args, { input }) => {
      const created = { id: comments.length + 1, body: JSON.parse(input).body };
      comments.push(created);
      return created;
    },
  });
  const post = () =>
    postUnparsedReview({
      publication: { tracker: createGhTracker({ repo: "o/r", gh }) },
      task: { id: "t1" },
      state: { publication: { pullRequest: { number: 12, draft: true } } },
      raw: "$(touch x) `id` ```diff\n<!-- software-factory-run-report:t1 -->",
      error: "bad json",
    });
  assert.deepEqual(await post(), { status: "posted", commentId: 1 });
  assert.deepEqual(await post(), { status: "posted", commentId: 1 });
  assert.equal(gh.calls.filter((c) => c.args.includes("POST")).length, 1);
  assert.ok(comments[0].body.includes("$(touch x)"));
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

test("createGhWriters: explicit credential vs gh fallback produce usable writers and identity", async () => {
  for (const credential of ["tok", undefined]) {
    const gh = fakeGh({ "api user": "who\n" });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const writers = await createGhWriters({
      repo: "o/r",
      issue: 7,
      credential,
      repositoryPath: ".",
      gh,
    });
    assert.equal(
      writers.identity.mode,
      credential ? "explicit-credential" : "gh-fallback"
    );
    assert.equal(writers.identity.login, "who");
    assert.equal(typeof writers.reporter.publish, "function");
    assert.equal(typeof writers.publication.git.publishBranch, "function");
    assert.equal(writers.publication.base, "main");
    assert.equal(typeof writers.discussionReader, "function");
  }
});

test("real runner executes the configured gh executable with env and stdin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-"));
  try {
    const script = join(dir, "gh");
    await writeFile(
      script,
      '#!/bin/sh\nprintf "%s|%s|" "$GH_TOKEN" "$*"\ncat\n'
    );
    await chmod(script, 0o755);
    const run = createGhRunner({ command: script, env: { GH_TOKEN: "abc" } });
    assert.equal(await run(["a", "b"], { input: "in" }), "abc|a b|in");
    const failing = join(dir, "bad");
    await writeFile(failing, "#!/bin/sh\necho oops >&2\nexit 3\n");
    await chmod(failing, 0o755);
    await assert.rejects(createGhRunner({ command: failing })(["x"]), /oops/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real runner exposes a bounded HTTP status without changing the failure message or exit code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-status-"));
  try {
    const failing = join(dir, "bad");
    await writeFile(
      failing,
      "#!/bin/sh\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n"
    );
    await chmod(failing, 0o755);
    await assert.rejects(
      createGhRunner({ command: failing })(["api"]),
      (error) => {
        assert.equal(error.status, 404);
        assert.equal(error.exitCode, 1);
        assert.match(error.message, /gh: Not Found \(HTTP 404\)/);
        return true;
      }
    );
    const noCode = join(dir, "no-code");
    await writeFile(
      noCode,
      "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n"
    );
    await chmod(noCode, 0o755);
    await assert.rejects(
      createGhRunner({ command: noCode })(["api"]),
      (error) => {
        assert.equal(Object.hasOwn(error, "status"), false);
        assert.equal(error.exitCode, 1);
        return true;
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real runner parses only a trailing bounded HTTP marker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-gh-status-trailing-"));
  try {
    await Promise.all(
      [
        ["mention", "see http 404 docs\\ngh: Forbidden (HTTP 403)", 403],
        [
          "earlier-marker",
          "Earlier (HTTP 404)\\ngh: Forbidden (HTTP 403)",
          403,
        ],
        ["missing-marker", "see HTTP 404 docs", undefined],
        ["out-of-range", "gh: Error (HTTP 999)", undefined],
      ].map(async ([name, stderr, expected]) => {
        const failing = join(dir, name);
        await writeFile(
          failing,
          `#!/bin/sh\nprintf '%b\\n' '${stderr}' >&2\nexit 1\n`
        );
        await chmod(failing, 0o755);
        await assert.rejects(
          createGhRunner({ command: failing })(["api"]),
          (error) => {
            if (expected === undefined)
              assert.equal(Object.hasOwn(error, "status"), false);
            else assert.equal(error.status, expected);
            return true;
          }
        );
      })
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("implementation wiring: token from env, repo inferred from origin, PR base main, issue is the report target", async () => {
  const dir = createScratchRepo(await mkdtemp(join(tmpdir(), "wiring-")));
  try {
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:owner/name.git"],
      { cwd: dir }
    );
    for (const [env, mode] of [
      [{ FACTORY_WRITER_TOKEN: "t" }, "explicit-credential"],
      [{}, "gh-fallback"],
    ]) {
      const gh = fakeGh({ "api user": "u\n" });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const writers = await createImplementationWriters({
        repositoryPath: dir,
        issue: 5,
        env,
        gh,
      });
      assert.equal(writers.identity.mode, mode);
      assert.deepEqual(
        { repo: writers.report.repo, issue: writers.report.issue },
        { repo: "owner/name", issue: 5 }
      );
      assert.equal(writers.publication.base, "main");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
