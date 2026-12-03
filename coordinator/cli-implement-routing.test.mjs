// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main, makePhaseRunner } from "./cli.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { issueTaskId } from "./issue-task.ts";
import { runStorageDirectory } from "./run-storage-directory.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const oldRun = "123e4567-e89b-12d3-a456-426614174000";
const routeArgs = (repo, stateDir) => [
  "run",
  "--issue",
  "1",
  "--repo",
  repo,
  "--state-dir",
  stateDir,
  "--route-saved-state",
  "--runner",
  "sandcastle",
  "--model",
  "new-model",
  "--codex-home",
  join(stateDir, "codex"),
];
const earlyFailures = {
  writer: /writer failed/,
  runner: /runner failed/,
  lease: /lock|lease/i,
};

async function fixture(body, kind) {
  if (Object.hasOwn(earlyFailures, kind)) kind = "question";
  const root = join(
    await realpath(tmpdir()),
    `factory-route-${process.pid}-${Date.now()}-${Math.random()}`
  );
  await mkdir(root, { recursive: true });
  try {
    const repo = createScratchRepo(join(root, "repo"));
    git(repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
    await writeFile(
      join(repo, ".factory.json"),
      JSON.stringify({ setup: [], checks: ["true"] })
    );
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "seed");
    const startingCommit = git(repo, "rev-parse", "HEAD");
    let head = startingCommit;
    if (kind === "pre-existing") {
      await writeFile(join(repo, "main-change.txt"), "main moved\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "move main");
      head = git(repo, "rev-parse", "HEAD");
    }
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    const taskId = issueTaskId("owner-repo", 1);
    const oldRuntime = join(stateDir, "runtime", taskId);
    await writeFile(
      join(stateDir, `${taskId}.json`),
      JSON.stringify({
        taskId,
        status: ["question", "no-new", "race"].includes(kind)
          ? "needs-human"
          : "checks-failed",
        ...(["question", "no-new", "race"].includes(kind)
          ? { reasonKind: "question" }
          : {
              checkAttempts: [
                { attribution: [{ attribution: "pre-existing" }] },
              ],
            }),
        sourceAssociation: { repo: "owner/repo", issue: 1 },
        runRepository: {
          status: "initialized",
          repositoryPath: join(oldRuntime, "repository"),
        },
        startingCommit,
        currentHead: startingCommit,
        executionConfig: {
          runner: "sandcastle",
          model: "old-model",
          modelSelection: { provider: "codex", model: "old-model" },
          checkCommands: ["false"],
        },
        request: { comments: ["old comment"] },
        diagnosticsRunIds: [oldRun],
        events: [
          { type: "diagnostics-linked", runId: oldRun },
          { type: "task-ended" },
        ],
        history: [],
      })
    );
    await body({ root, repo, stateDir, taskId, head, oldRuntime });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const kind of ["question", "pre-existing"])
  test(`route-saved-state archives ${kind} and starts a current-config retry`, () =>
    fixture(async ({ repo, stateDir, taskId, head, oldRuntime }) => {
      let runnerOptions;
      let correlation;
      let runner;
      const log = console.log;
      const error = console.error;
      console.log = () => {};
      console.error = () => {};
      let result;
      try {
        result = await main(routeArgs(repo, stateDir), {
          coordinatorIdentity,
          fetchIssue: async () => ({
            title: "Task",
            body: "Do it",
            comments:
              kind === "pre-existing"
                ? ["old comment"]
                : ["old comment", "new comment"],
          }),
          createWriters: async () => ({
            identity: { mode: "gh-fallback", login: "test" },
            report: { local: true },
            publication: {},
          }),
          createPhaseRunner: async (...runnerArgs) => {
            runnerOptions = runnerArgs[0];
            correlation = runnerArgs[5];
            runner = await makePhaseRunner(...runnerArgs);
            // The routed runner, with its one model phase scripted: every other member delegates to it.
            const routed = runner;
            return {
              reportsReadiness: routed.reportsReadiness,
              run: async (phase) => {
                assert.equal(phase, "implementation");
                return { result: "question", questions: ["Need a decision"] };
              },
              close: (...args) => routed.close(...args),
            };
          },
        });
      } finally {
        console.log = log;
        console.error = error;
      }
      assert.equal(result, 3);
      assert.deepEqual(runnerOptions.modelSelection, {
        provider: "codex",
        model: "new-model",
      });
      const saved = JSON.parse(
        await readFile(join(stateDir, `${taskId}.json`), "utf8")
      );
      assert.equal(saved.status, "needs-human");
      assert.equal(runner.model, "new-model");
      assert.deepEqual(runner.checks, ["true"]);
      assert.equal(saved.executionConfig.model, "new-model");
      assert.deepEqual(
        saved.executionConfig.modelSelection,
        runner.modelSelection
      );
      assert.deepEqual(saved.executionConfig.checkCommands, ["true"]);
      assert.equal(saved.executionConfig.factoryConfigCommit, head);
      assert.equal(saved.startingCommit, head);
      assert.equal(
        saved.retryOf.status,
        kind === "question" ? "needs-human" : "checks-failed"
      );
      const runtime = runStorageDirectory({
        stateDirectory: stateDir,
        taskId,
        runId: correlation.runId,
        retry: true,
      });
      assert.equal(
        saved.runRepository.repositoryPath,
        join(runtime, "repository")
      );
      assert.equal(correlation.retry, true);
      assert.equal(runner.runtimeDirectory, runtime);
      assert.notEqual(runtime, oldRuntime);
      assert.ok(!runtime.startsWith(`${oldRuntime}/`));
      assert.ok(!oldRuntime.startsWith(`${runtime}/`));
      const archived = await readdir(join(stateDir, "archive", taskId));
      assert.deepEqual(archived, [`${oldRun}.json`]);
      const archivedState = JSON.parse(
        await readFile(join(stateDir, "archive", taskId, archived[0]), "utf8")
      );
      assert.equal(
        archivedState.status,
        kind === "question" ? "needs-human" : "checks-failed"
      );
    }, kind));

const refusals = ["no-new", "unmoved-main", "race"];
for (const kind of [...refusals, ...Object.keys(earlyFailures)])
  test(`${kind} preserves state and writes one request summary`, () =>
    fixture(async ({ repo, stateDir, taskId }) => {
      const statePath = join(stateDir, `${taskId}.json`);
      const before = await readFile(statePath);
      const race = kind === "race";
      const early = earlyFailures[kind];
      if (kind === "lease")
        await writeFile(join(stateDir, "active-task.lock"), "{}");
      const changed = JSON.stringify({ ...JSON.parse(before), runNumber: 3 });
      const summaryPath = join(stateDir, "summary.md");
      const previous = {
        actions: process.env.GITHUB_ACTIONS,
        summary: process.env.GITHUB_STEP_SUMMARY,
        enabled: process.env.FACTORY_ACTIONS_SUMMARY,
      };
      process.env.GITHUB_ACTIONS = "true";
      process.env.GITHUB_STEP_SUMMARY = summaryPath;
      process.env.FACTORY_ACTIONS_SUMMARY = "1";
      try {
        await assert.rejects(
          main(routeArgs(repo, stateDir), {
            coordinatorIdentity,
            fetchIssue: async () => ({
              title: "Task",
              body: "Do it",
              comments:
                race || early
                  ? ["old comment", "new comment"]
                  : ["old comment"],
            }),
            createWriters: () => {
              if (kind === "writer") throw new Error("writer failed");
              if (race || early) return { identity: { mode: "gh-fallback" } };
              throw new Error("writers must not be created");
            },
            createPhaseRunner: async () => {
              if (kind === "runner") throw new Error("runner failed");
              if (race) await writeFile(statePath, changed);
              return {
                run() {
                  assert.fail("the refused retry must not run a phase");
                },
              };
            },
          }),
          race
            ? { code: "cap-reached" }
            : (early ?? /post a comment on the issue/)
        );
        assert.deepEqual(
          await readFile(statePath),
          race ? Buffer.from(changed) : before
        );
        const stateEntries = await readdir(stateDir);
        assert.ok(!stateEntries.includes("archive"));
        assert.ok(!stateEntries.includes("runtime"));
        const summary = await readFile(summaryPath, "utf8");
        assert.equal(summary.match(/### Implementation request/g)?.length, 1);
        if (early) {
          assert.ok(summary.includes(`Route: retry of run \`${oldRun}\``));
          assert.match(summary, /needs-human.*question.*run 2 of 3/);
          assert.doesNotMatch(summary, /Refusal:|writer failed|runner failed/);
          return;
        }
        assert.ok(
          summary.includes(
            race ? "Refusal: cap-reached" : "Refusal: no-new-input"
          )
        );
        assert.match(
          summary,
          race
            ? /Next action: Start a new task/
            : /Next action: Post a comment on the issue/
        );
      } finally {
        for (const [key, value] of [
          ["GITHUB_ACTIONS", previous.actions],
          ["GITHUB_STEP_SUMMARY", previous.summary],
          ["FACTORY_ACTIONS_SUMMARY", previous.enabled],
        ]) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }, kind));
