// Readiness preparation and dispatch carry the one explicit source issue to the executing child and never report
// activity themselves. A fake `gh` on PATH serves the issue and logs every call; the engine dispatch is injected.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

test("preparation carries an explicit --source-issue to the child and creates no state, activity or label call", () =>
  withFixture(async ({ state, dispatched, execution, dispatch, ghCalls }) => {
    await runReadinessCommand([...execution, "--source-issue", "7"], {
      dispatch,
    });
    assert.equal(dispatched.length, 1);
    assert.equal(sourceFlag(dispatched[0]), "o/r#7");
    assert.equal(dispatched[0].includes("--readiness-only"), true);
    // Only the pinned request exists: no run record, no attempt.
    assert.deepEqual((await readdir(state)).sort(), ["requests"]);
    assert.deepEqual(await ghCalls(), [
      "issue view 9 --repo o/r --json number,title,body,state,url,labels,comments",
    ]);
  }));

test("preparation without an explicit source issue dispatches none: the readiness issue is a report destination, not an association", () =>
  withFixture(async ({ dispatched, execution, dispatch }) => {
    await runReadinessCommand(execution, { dispatch });
    assert.equal(sourceFlag(dispatched[0]), undefined);
  }));

test("a setup retry carries the parent's saved association and refuses a changed one before preparing anything", () =>
  withFixture(async ({ state, dispatched, execution, dispatch }) => {
    const saved = {
      taskId: TASK_ID,
      status: "failed",
      sourceAssociation: { repo: "o/r", issue: 7 },
    };
    await writeFile(join(state, `${TASK_ID}.json`), JSON.stringify(saved));
    await runReadinessCommand([...execution, "--retry-setup"], { dispatch });
    assert.equal(sourceFlag(dispatched[0]), "o/r#7");
    assert.equal(dispatched[0].includes("--retry-setup"), true);

    await rm(join(state, "requests"), { recursive: true });
    await assert.rejects(
      runReadinessCommand(
        [...execution, "--retry-setup", "--source-issue", "8"],
        { dispatch }
      ),
      /saved with source issue o\/r#7 but o\/r#8 was supplied/
    );
    assert.equal(dispatched.length, 1);
    assert.deepEqual(await readdir(state), [`${TASK_ID}.json`]);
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
