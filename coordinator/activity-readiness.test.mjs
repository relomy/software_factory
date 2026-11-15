// Readiness preparation and dispatch carry the one explicit source issue to the executing child and never report
// activity themselves. A fake `gh` on PATH serves the issue and logs every call; the engine dispatch is injected.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readinessTaskId, runReadinessCommand } from "./readiness.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const TASK_ID = readinessTaskId("o/r", 9);

async function withFixture(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-act-readiness-"));
  const originalPath = process.env.PATH;
  try {
    const bin = join(root, "bin");
    const repo = join(root, "repo");
    const state = join(root, "state");
    const calls = join(root, "calls.log");
    await mkdir(bin);
    await mkdir(repo);
    await mkdir(state);
    await writeFile(
      join(root, "issue.json"),
      JSON.stringify({
        number: 9,
        title: "Title",
        body: "Body",
        state: "OPEN",
        url: "https://example.test/issues/9",
        labels: [],
        comments: [],
      })
    );
    await writeFile(join(root, "comments.json"), "[[]]");
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh
echo "$@" >> "${calls}"
case "$1 $2" in
  "issue view") cat "${join(root, "issue.json")}" ;;
  "api --paginate") cat "${join(root, "comments.json")}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 }
    );
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "factory@example.invalid");
    git(repo, "config", "user.name", "Factory Test");
    git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(repo, "f.txt"), "x");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "seed");
    process.env.PATH = `${bin}:${originalPath}`;
    const dispatched = [];
    const dispatch = (cliArguments) => {
      dispatched.push(cliArguments);
      return 0;
    };
    const execution = [
      "--repo",
      repo,
      "--issue",
      "9",
      "--branch",
      "main",
      "--codex-home",
      join(root, "codex"),
      "--state-dir",
      state,
    ];
    await body({
      root,
      repo,
      state,
      dispatched,
      execution,
      dispatch,
      ghCalls: async () =>
        (await readFile(calls, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean),
    });
  } finally {
    process.env.PATH = originalPath;
    process.exitCode = undefined;
    await rm(root, { recursive: true, force: true });
  }
}

const sourceFlag = (cliArguments) => {
  const at = cliArguments.indexOf("--source-issue");
  return at < 0 ? undefined : cliArguments[at + 1];
};

test("preparation carries --issue as the source association and creates no state, activity or label call", () =>
  withFixture(async ({ state, dispatched, execution, dispatch, ghCalls }) => {
    await runReadinessCommand(execution, { dispatch });
    assert.equal(dispatched.length, 1);
    assert.equal(sourceFlag(dispatched[0]), "o/r#9");
    assert.equal(dispatched[0].includes("--readiness-only"), true);
    // Only the pinned request exists: no run record, no attempt.
    assert.deepEqual((await readdir(state)).sort(), ["requests"]);
    assert.deepEqual(await ghCalls(), [
      "issue view 9 --repo o/r --json number,title,body,state,url,labels,comments",
    ]);
  }));

test("an explicit --source-issue that names --issue is accepted; one that differs is refused before anything is prepared", () =>
  withFixture(async ({ state, dispatched, execution, dispatch }) => {
    await runReadinessCommand([...execution, "--source-issue", "o/r#9"], {
      dispatch,
    });
    assert.equal(sourceFlag(dispatched[0]), "o/r#9");
    await rm(join(state, "requests"), { recursive: true });
    for (const other of ["7", "other/repo#9"])
      await assert.rejects(
        runReadinessCommand([...execution, "--source-issue", other], {
          dispatch,
        }),
        /--source-issue .* differs from --issue o\/r#9/
      );
    assert.equal(dispatched.length, 1);
    assert.deepEqual(await readdir(state), []);
  }));

test("a setup retry inherits the parent's saved association and refuses a different one before preparing anything", () =>
  withFixture(async ({ state, dispatched, execution, dispatch }) => {
    const parent = (issue) =>
      writeFile(
        join(state, `${TASK_ID}.json`),
        JSON.stringify({
          taskId: TASK_ID,
          status: "failed",
          sourceAssociation: { repo: "o/r", issue },
        })
      );
    await parent(9);
    await runReadinessCommand([...execution, "--retry-setup"], { dispatch });
    assert.equal(sourceFlag(dispatched[0]), "o/r#9");
    assert.equal(dispatched[0].includes("--retry-setup"), true);

    await rm(join(state, "requests"), { recursive: true });
    await parent(7);
    await assert.rejects(
      runReadinessCommand([...execution, "--retry-setup"], { dispatch }),
      /saved with source issue o\/r#7 but o\/r#9 was supplied/
    );
    assert.equal(dispatched.length, 1);
    assert.deepEqual(await readdir(state), [`${TASK_ID}.json`]);
  }));

// An answer continuation needs the saved parent, its pinned request, the published question and a human answer.
async function seedContinuation({ state, root }, association) {
  const marker = `<!-- software-factory-readiness:${TASK_ID}/readiness-1 -->`;
  const body = `${marker}\n### Readiness questions\n\n- Which?\n\nPlease answer these questions before implementation proceeds.`;
  await writeFile(
    join(root, "comments.json"),
    JSON.stringify([
      [
        {
          id: 100,
          body,
          created_at: "2026-11-09T00:00:00Z",
          html_url: "https://example.test/comment/100",
        },
        {
          id: 201,
          body: "Answer",
          created_at: "2026-11-09T00:01:00Z",
          html_url: "https://example.test/comment/201",
        },
      ],
    ])
  );
  await mkdir(join(state, "requests"));
  await writeFile(
    join(state, `${TASK_ID}.json`),
    JSON.stringify({
      taskId: TASK_ID,
      status: "needs-human",
      questions: ["Which?"],
      inputIdentity: { specRevision: "b".repeat(40) },
      events: [],
      ...(association ? { sourceAssociation: association } : {}),
      history: [
        {
          phase: "readiness",
          status: "completed",
          attempt: 1,
          result: { result: "question", questions: ["Which?"] },
        },
      ],
    })
  );
  await writeFile(
    join(state, "requests", `${TASK_ID}.json`),
    JSON.stringify({
      id: TASK_ID,
      title: "Title",
      request: "Body",
      input: { head: "a".repeat(40), specRevision: "b".repeat(40) },
    })
  );
  await writeFile(
    join(state, `publication-${TASK_ID}-readiness-1.json`),
    JSON.stringify({
      taskId: TASK_ID,
      identity: `${TASK_ID}/readiness-1`,
      repository: "o/r",
      issueNumber: 9,
      status: "published",
      comment: {
        id: "100",
        bodyDigest: createHash("sha256").update(body).digest("hex"),
      },
    })
  );
}

const continueArguments = (execution, ...extra) => [
  "continue",
  ...execution,
  "--task-id",
  TASK_ID,
  "--answer-comment-id",
  "201",
  ...extra,
];

test("an answer continuation carries --issue to the accepted child for a legacy parent and inherits an equal saved association", () =>
  withFixture(async (fixture) => {
    const { dispatched, execution, dispatch } = fixture;
    await seedContinuation(fixture, undefined);
    await runReadinessCommand(continueArguments(execution), { dispatch });
    assert.equal(sourceFlag(dispatched[0]), "o/r#9");
    assert.equal(dispatched[0].includes("--readiness-only"), true);
  }));

test("an answer continuation refuses --issue when it differs from the parent's saved association, before pinning an answer", () =>
  withFixture(async (fixture) => {
    const { state, dispatched, execution, dispatch } = fixture;
    await seedContinuation(fixture, { repo: "o/r", issue: 7 });
    await assert.rejects(
      runReadinessCommand(continueArguments(execution), { dispatch }),
      /saved with source issue o\/r#7 but o\/r#9 was supplied/
    );
    assert.equal(dispatched.length, 0);
    assert.deepEqual((await readdir(join(state, "requests"))).length, 1);
  }));

test("an association-shaped input.sourceIssue on a readiness parent is never taken as the content pin: the continuation is refused before pinning", () =>
  withFixture(async (fixture) => {
    const { state, dispatched, execution, dispatch } = fixture;
    await seedContinuation(fixture, undefined);
    const requestPath = join(state, "requests", `${TASK_ID}.json`);
    const request = JSON.parse(await readFile(requestPath, "utf8"));
    request.input.sourceIssue = { repo: "o/r", issue: 9 };
    await writeFile(requestPath, JSON.stringify(request));
    await assert.rejects(
      runReadinessCommand(continueArguments(execution), { dispatch }),
      /Issue requirements changed since the parent readiness run/
    );
    assert.equal(dispatched.length, 0);
    assert.deepEqual(
      (await readdir(state)).filter((n) => n.startsWith("answer-")),
      []
    );
  }));

test("readiness publish accepts no source issue", () =>
  withFixture(async ({ state, execution, dispatch }) => {
    await assert.rejects(
      runReadinessCommand(
        [
          "publish",
          "--repo",
          execution[1],
          "--issue",
          "9",
          "--state-dir",
          state,
          "--source-issue",
          "7",
        ],
        { dispatch }
      ),
      /does not apply to readiness publish/
    );
  }));
