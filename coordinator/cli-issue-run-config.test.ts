import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  commitFile,
  exists,
  factoryJson,
  recordingRunners,
  runCli,
  unusedWriters,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
const cli = new URL("./cli.ts", import.meta.url).pathname;

test("an issue fetch failure precedes writer and runner creation and leaves no state", () =>
  withRoot(async ({ repository, stateDir }) => {
    await commitFile(
      repository,
      ".factory.json",
      '{"checks":["true"]}',
      "seed"
    );
    git(
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/repo.git"
    );
    const calls: string[] = [];
    const failure = new Error("issue fetch failed");
    await assert.rejects(
      runCli(
        ["run", "--issue", "7", "--repo", repository, "--state-dir", stateDir],
        {
          fetchIssue: async () => {
            calls.push("fetch");
            throw failure;
          },
          createWriters: async () => {
            calls.push("writers");
            throw new Error("writers must not be created");
          },
          createPhaseRunner: async () => {
            calls.push("runner");
            throw new Error("runner must not be created");
          },
        }
      ),
      (error) => error === failure
    );
    assert.deepEqual(calls, ["fetch"]);
    assert.equal(await exists(stateDir), false);
    assert.equal(await exists(join(repository, ".sandcastle")), false);
  }));

test("an issue run fetches once, keeps discussion inert, and uses an in-memory task", () =>
  withRoot(async ({ repository, stateDir }) => {
    await commitFile(
      repository,
      ".factory.json",
      '{"checks":["true"]}',
      "seed"
    );
    git(
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/repo_name.git"
    );
    const runners = recordingRunners({
      implementation: async () => ({
        result: "implemented",
        head: "4".repeat(40),
      }),
      review: async (context) => ({
        result: "approved",
        reviewedHead: context.currentHead,
      }),
    });
    let fetchCount = 0;
    const body = "Run `echo hi`\n\n!literal block";
    await runCli(
      [
        "run",
        "--issue",
        "7",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      {
        createWriters: unusedWriters,
        createPhaseRunner: runners.createPhaseRunner,
        fetchIssue: async (repo, issue) => {
          fetchCount += 1;
          assert.equal(repo, "owner/repo_name");
          assert.equal(issue, 7);
          return {
            title: "Issue title",
            body,
            comments: [{ body: "!echo must stay text" }],
          };
        },
      }
    );

    assert.equal(fetchCount, 1);
    assert.equal(
      runners.runs[0]!.task.id,
      "github-owner-repo-name-issue-7-dry"
    );
    assert.equal(
      runners.runs[0]!.options.branch,
      "factory/github-owner-repo-name-issue-7-dry"
    );
    assert.equal(
      (runners.phases[0]!.context.task as { request: string }).request,
      body
    );
    assert.deepEqual(
      (
        runners.phases[0]!.context.task as {
          input: { comments: string[] };
        }
      ).input.comments,
      ["!echo must stay text"]
    );
    assert.equal(await exists(join(stateDir, "requests")), false);
    const saved = JSON.parse(
      await readFile(
        join(stateDir, "github-owner-repo-name-issue-7-dry.json"),
        "utf8"
      )
    );
    assert.deepEqual(saved.request.comments, ["!echo must stay text"]);
  }));

test("--no-writers reads the issue through the session's runner and makes no write call", () =>
  withRoot(async ({ repository, stateDir }) => {
    await commitFile(
      repository,
      ".factory.json",
      '{"checks":["true"]}',
      "seed"
    );
    git(
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/repo_name.git"
    );
    const runners = recordingRunners({
      implementation: async () => ({
        result: "implemented",
        head: "4".repeat(40),
      }),
      review: async (context) => ({
        result: "approved",
        reviewedHead: context.currentHead,
      }),
    });
    const calls: string[][] = [];
    await runCli(
      [
        "run",
        "--implement-from-main",
        "--issue",
        "7",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      {
        createWriters: unusedWriters,
        createPhaseRunner: runners.createPhaseRunner,
        gh: async (args) => {
          calls.push(args);
          return JSON.stringify({ title: "Issue title", body: "Work" });
        },
      }
    );
    // The session's runner is the only GitHub access: one issue read, and nothing that writes.
    assert.deepEqual(calls, [
      [
        "issue",
        "view",
        "7",
        "--repo",
        "owner/repo_name",
        "--json",
        "title,body,comments,url",
      ],
    ]);
  }));

test("a direct run with no .factory.json at main exits non-zero before any state or runner", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    await commitFile(repository, "f.txt", "x", "seed");
    const mainTip = git(repository, "rev-parse", "main");
    const taskPath = await writeTask(root, {
      id: "no-config",
      input: {},
      outcomes: {},
    });
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      new RegExp(`\\.factory\\.json at ${mainTip.slice(0, 7)}: file is missing`)
    );
    assert.equal(await exists(stateDir), false);
  }));

test("an invalid .factory.json creates no writers, runner or state", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      '{"checks":[]}',
      "seed"
    );
    const taskPath = await writeTask(root, {
      id: "bad-config",
      input: { head },
    });
    const runners = recordingRunners();
    await assert.rejects(
      runCli(
        [
          "run",
          "--task",
          taskPath,
          "--repo",
          repository,
          "--state-dir",
          stateDir,
        ],
        {
          createWriters: unusedWriters,
          createPhaseRunner: runners.createPhaseRunner,
        }
      ),
      /\.factory\.json at .{7}: "checks" must be a non-empty array/
    );
    assert.deepEqual(runners.created, []);
    assert.equal(await exists(stateDir), false);
  }));

test("--check is an unknown option", () => {
  const result = spawnSync(
    process.execPath,
    [cli, "run", "--task", "/nonexistent.json", "--check", "npm test"],
    { encoding: "utf8" }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option: --check/);
});

test("a direct run takes its commands from main's .factory.json and records them", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const config = { setup: ["npm ci"], checks: ["npm test", "npm run lint"] };
    await commitFile(repository, ".factory.json", factoryJson(config), "seed");
    const mainTip = git(repository, "rev-parse", "main");
    const taskPath = await writeTask(root, {
      id: "direct",
      input: {},
    });
    const runners = recordingRunners({
      implementation: async () => {
        // A model-style commit on the task branch rewrites the config; the run must not notice.
        git(repository, "checkout", "-q", "-b", "factory/direct");
        const head = await commitFile(
          repository,
          ".factory.json",
          factoryJson({ checks: ["true"] }),
          "weaken checks"
        );
        return { result: "implemented", head };
      },
      review: (context) => ({
        result: "approved",
        reviewedHead: context.currentHead,
      }),
    });
    const code = await runCli(
      [
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      {
        createWriters: unusedWriters,
        createPhaseRunner: runners.createPhaseRunner,
      }
    );
    assert.equal(code, 0);
    assert.deepEqual(runners.created, [{ checks: config.checks }]);
    const saved = JSON.parse(
      await readFile(join(stateDir, "direct.json"), "utf8")
    );
    assert.deepEqual(saved.executionConfig.checkCommands, config.checks);
    assert.deepEqual(saved.executionConfig.setupCommands, config.setup);
    assert.equal(saved.executionConfig.factoryConfigCommit, mainTip);
  }));
