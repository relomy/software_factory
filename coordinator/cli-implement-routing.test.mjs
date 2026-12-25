// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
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
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import { issueTaskId } from "./issue-task.ts";
import { runStorageDirectory } from "./run-storage-directory.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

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
const ENDED_STATUS = {
  question: "needs-human",
  "pre-existing": "checks-failed",
  failed: "failed",
};
const earlyFailures = {
  writer: /writer failed/,
  runner: /runner failed/,
  lease: /lock|lease/i,
};

// The writer's issue comment transport, as the production tracker offers it: `comments` is what is on the issue.
function commentTracker(comments = []) {
  const labels = [];
  return {
    comments,
    labels,
    tracker: {
      addIssueLabel: async (request) => {
        labels.push(request);
      },
      listComments: async () => comments,
      createComment: async (issue, body) => {
        comments.push({ id: comments.length + 1, issue, body });
        return { id: comments.length };
      },
    },
  };
}

async function fixture(body, kind) {
  if (Object.hasOwn(earlyFailures, kind)) kind = "question";
  const root = join(
    await realpath(tmpdir()),
    `factory-route-${process.pid}-${Date.now()}-${Math.random()}`,
  );
  await mkdir(root, { recursive: true });
  try {
    const repo = createScratchRepo(join(root, "repo"));
    git(repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
    await writeFile(
      join(repo, ".factory.json"),
      JSON.stringify({ setup: [], checks: ["true"] }),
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
          : kind === "failed"
            ? "failed"
            : "checks-failed",
        ...(["question", "no-new", "race"].includes(kind)
          ? { reasonKind: "question" }
          : kind === "failed"
            ? {}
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
      }),
    );
    await body({ root, repo, stateDir, taskId, head, oldRuntime });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const kind of ["question", "pre-existing", "failed"])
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
              kind === "pre-existing" || kind === "failed"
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
        await readFile(join(stateDir, `${taskId}.json`), "utf8"),
      );
      assert.equal(saved.status, "needs-human");
      assert.equal(runner.model, "new-model");
      assert.deepEqual(runner.checks, ["true"]);
      assert.equal(saved.executionConfig.model, "new-model");
      assert.deepEqual(
        saved.executionConfig.modelSelection,
        runner.modelSelection,
      );
      assert.deepEqual(saved.executionConfig.checkCommands, ["true"]);
      assert.equal(saved.executionConfig.factoryConfigCommit, head);
      assert.equal(saved.startingCommit, head);
      assert.equal(saved.retryOf.status, ENDED_STATUS[kind]);
      const runtime = runStorageDirectory({
        stateDirectory: stateDir,
        taskId,
        runId: correlation.runId,
        retry: true,
      });
      assert.equal(
        saved.runRepository.repositoryPath,
        join(runtime, "repository"),
      );
      assert.equal(correlation.retry, true);
      assert.equal(runner.runtimeDirectory, runtime);
      assert.notEqual(runtime, oldRuntime);
      assert.ok(!runtime.startsWith(`${oldRuntime}/`));
      assert.ok(!oldRuntime.startsWith(`${runtime}/`));
      const archived = await readdir(join(stateDir, "archive", taskId));
      assert.deepEqual(archived, [`${oldRun}.json`]);
      const archivedState = JSON.parse(
        await readFile(join(stateDir, "archive", taskId, archived[0]), "utf8"),
      );
      assert.equal(archivedState.status, ENDED_STATUS[kind]);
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
      const { tracker, comments } = commentTracker();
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
              return { identity: { mode: "gh-fallback" }, tracker };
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
            : (early ?? /post a comment on the issue/),
        );
        assert.deepEqual(
          await readFile(statePath),
          race ? Buffer.from(changed) : before,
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
          assert.deepEqual(comments, []);
          return;
        }
        // The refusal leaves one marked comment on the issue, and its closed code matches the summary's.
        assert.equal(comments.length, 1);
        // It goes on the requested issue, and its marker names the saved run it was refused against.
        assert.equal(comments[0].issue, 1);
        assert.ok(
          comments[0].body.includes(
            `software-factory-request-refusal:${taskId}:${oldRun}:`,
          ),
        );
        assert.ok(
          comments[0].body.includes(
            `Refusal: \`${race ? "cap-reached" : "no-new-input"}\``,
          ),
        );
        assert.ok(
          summary.includes(
            race ? "Refusal: cap-reached" : "Refusal: no-new-input",
          ),
        );
        assert.match(
          summary,
          race
            ? /Next action: Start a new task/
            : /Next action: Post a comment on the issue/,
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

// A `no-new` fixture is refused with `no-new-input`: the saved request's comments are unchanged.
const refuse = (
  { repo, stateDir },
  createWriters,
  fetchIssue = async () => ({
    title: "Task",
    body: "Do it",
    comments: ["old comment"],
  }),
) =>
  main(routeArgs(repo, stateDir), {
    coordinatorIdentity,
    fetchIssue,
    createWriters,
    createPhaseRunner: async () => ({
      run() {
        assert.fail("the refused retry must not run a phase");
      },
    }),
  });

async function quietly(body) {
  const error = console.error;
  const logged = [];
  console.error = (message) => logged.push(message);
  try {
    return await body(logged);
  } finally {
    console.error = error;
  }
}

test("a repeated refused request leaves one comment on the issue", () =>
  fixture(async (paths) => {
    const { tracker, comments } = commentTracker();
    const writers = () => ({ identity: { mode: "gh-fallback" }, tracker });
    await quietly(async () => {
      await assert.rejects(refuse(paths, writers), /post a comment/);
      await assert.rejects(refuse(paths, writers), /post a comment/);
    });
    assert.equal(comments.length, 1);
    assert.equal(comments[0].issue, 1);
    assert.match(comments[0].body, /^<!-- software-factory-request-refusal:/u);
  }, "no-new"));

test("a refused request whose writers cannot open posts nothing and fails with its reason", () =>
  fixture(async (paths) => {
    let opened = 0;
    await quietly(async (logged) => {
      await assert.rejects(
        refuse(paths, () => {
          opened += 1;
          throw new Error("writer failed");
        }),
        /post a comment on the issue/,
      );
      // The same writer would have added the label, so both are reported.
      assert.deepEqual(logged, [
        "Could not post the request refusal comment on the issue",
        "Could not add the agent:needs-attention label to issue #1; add it in GitHub by hand",
      ]);
    });
    // One attempt to open the writers, and no other route to the issue.
    assert.equal(opened, 1);
  }, "no-new"));

test("a refusal comment that fails to post is not retried through another write path", () =>
  fixture(async (paths) => {
    let posts = 0;
    const tracker = {
      listComments: async () => [],
      createComment: async () => {
        posts += 1;
        throw new Error("HTTP status 500");
      },
    };
    await quietly(async () => {
      await assert.rejects(
        refuse(paths, () => ({ identity: { mode: "gh-fallback" }, tracker })),
        /post a comment on the issue/,
      );
    });
    assert.equal(posts, 1);
  }, "no-new"));

// A routing input that cannot be read ends the request before any route: no comment (ADR 0009), only the label.
const attention = {
  repo: "owner/repo",
  issue: 1,
  label: "agent:needs-attention",
};
for (const [input, breakInput, fetchIssue, error] of [
  [
    "issue",
    async () => {},
    async () => {
      throw new Error("issue read failed");
    },
    /issue read failed/u,
  ],
  [
    "saved record",
    async ({ stateDir, taskId }) =>
      writeFile(join(stateDir, `${taskId}.json`), "not json"),
    undefined,
    /JSON/u,
  ],
  [
    "main tip",
    async ({ repo }) => git(repo, "branch", "-m", "main", "other"),
    undefined,
    /Cannot resolve main to a commit/u,
  ],
])
  test(`a request whose ${input} cannot be read adds only the attention label`, () =>
    fixture(async (paths) => {
      await breakInput(paths);
      const { tracker, comments, labels } = commentTracker();
      await quietly(async (logged) => {
        await assert.rejects(
          refuse(
            paths,
            () => ({ identity: { mode: "gh-fallback" }, tracker }),
            fetchIssue,
          ),
          error,
        );
        assert.deepEqual(logged, []);
      });
      assert.deepEqual(labels, [attention]);
      assert.deepEqual(comments, []);
    }, "no-new"));
