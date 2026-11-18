// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { runMarker } from "./publication.mjs";

const cli = new URL("./cli.mjs", import.meta.url).pathname;
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const factoryJson = (config) => JSON.stringify(config);

async function commitFile(repository, name, contents, message) {
  await writeFile(join(repository, name), contents);
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

async function withRoot(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-cli-config-"));
  try {
    const repository = join(root, "repo");
    git(root, "init", "-q", "-b", "main", repository);
    git(repository, "config", "user.email", "factory@example.invalid");
    git(repository, "config", "user.name", "Factory Test");
    await body({ root, repository, stateDir: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeTask(root, task) {
  const path = join(root, "task.json");
  await writeFile(path, JSON.stringify(task));
  return path;
}

const exists = (path) =>
  stat(path).then(
    () => true,
    () => false
  );

// Runs the CLI in-process with its console output captured.
async function runCli(args, deps) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await main(args, { coordinatorIdentity, ...deps });
  } finally {
    console.log = log;
    console.error = error;
  }
}

// A phase runner factory that records the checks it was built with and what each phase saw.
function recordingRunners(handlers = {}) {
  const created = [];
  const runs = [];
  const setups = [];
  const phases = [];
  return {
    created,
    runs,
    setups,
    phases,
    createPhaseRunner: (options, task, stateDirectory, checks, setup) => {
      created.push({ checks });
      runs.push({ options, task, stateDirectory, checks });
      setups.push(setup);
      return {
        async run(phase, context) {
          phases.push({ phase, context });
          if (handlers[phase]) return handlers[phase](context);

          if (phase === "checks") return { result: "passed" };
          throw new Error(`unexpected phase ${phase}`);
        },
      };
    },
  };
}

const unusedWriters = () => {
  throw new Error("writers must not be created");
};

test("model commands reject unknown providers, omitted models and fixture providers without invocation", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      '{"checks":["true"]}',
      "seed"
    );
    const taskPath = await writeTask(root, {
      id: "invalid-selection",
      request: "Investigate",
      input: { head },
    });
    for (const [flags, error] of [
      [
        ["--runner", "sandcastle", "--provider", "unknown", "--model", "alias"],
        /Unknown provider/,
      ],
      [["--runner", "sandcastle"], /explicit --model/],
      [["--provider", "codex"], /requires the sandcastle runner/],
      [["--runner", "sandcastle", "--provider", "claude"], /explicit --model/],
      [["--claude-token-file", "/private/token"], /requires.*claude/],
      [
        [
          "--runner",
          "sandcastle",
          "--model",
          "alias",
          "--claude-token-file",
          "/private/token",
        ],
        /requires.*claude/,
      ],
      [
        [
          "--runner",
          "sandcastle",
          "--model",
          "alias",
          "--provider",
          "claude",
          "--codex-home",
          "/private/codex",
        ],
        /requires.*codex/,
      ],
    ])
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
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
            ...flags,
          ],
          {
            createPhaseRunner: () =>
              assert.fail("invalid selection invoked a runner"),
          }
        ),
        error
      );
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: an alias is persisted before invocation and exposed in phase context`, () =>
    withRoot(async ({ root, repository, stateDir }) => {
      const head = await commitFile(
        repository,
        ".factory.json",
        '{"checks":["true"]}',
        "seed"
      );
      const taskPath = await writeTask(root, {
        id: "selection",
        request: "Investigate",
        input: { head },
      });
      const selection = { provider, model: "latest-alias" };
      const code = await runCli(
        [
          "run",
          "--task",
          taskPath,
          "--repo",
          repository,
          "--state-dir",
          stateDir,
          "--runner",
          "sandcastle",
          "--model",
          "latest-alias",
          ...(provider === "claude"
            ? [
                "--provider",
                provider,
                "--claude-token-file",
                "/private/auth-input",
              ]
            : []),
        ],
        {
          createPhaseRunner: (options) => {
            assert.deepEqual(options.modelSelection, selection);
            return {
              async run(phase, context) {
                assert.equal(phase, "implementation");
                const saved = JSON.parse(
                  await readFile(join(stateDir, "selection.json"), "utf8")
                );
                assert.deepEqual(
                  saved.executionConfig.modelSelection,
                  selection
                );
                assert.equal(
                  JSON.stringify(saved).includes("/private/auth-input"),
                  false
                );
                assert.deepEqual(context.modelSelection, selection);
                return { result: "question", questions: ["Which behavior?"] };
              },
            };
          },
        }
      );
      assert.equal(code, 3);
    }));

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
    const calls = [];
    const failure = new Error("issue fetch failed");
    await assert.rejects(
      runCli(
        ["run", "--issue", "7", "--repo", repository, "--state-dir", stateDir],
        {
          fetchIssue: async () => {
            calls.push("fetch");
            throw failure;
          },
          createWriters: () => calls.push("writers"),
          createPhaseRunner: () => calls.push("runner"),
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
    assert.equal(runners.runs[0].task.id, "github-owner-repo-name-issue-7-dry");
    assert.equal(
      runners.runs[0].options.branch,
      "factory/github-owner-repo-name-issue-7-dry"
    );
    assert.equal(runners.phases[0].context.task.request, body);
    assert.deepEqual(runners.phases[0].context.task.input.comments, [
      "!echo must stay text",
    ]);
    assert.equal(await exists(join(stateDir, "requests")), false);
    const saved = JSON.parse(
      await readFile(
        join(stateDir, "github-owner-repo-name-issue-7-dry.json"),
        "utf8"
      )
    );
    assert.deepEqual(saved.request.comments, ["!echo must stay text"]);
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

test("--no-writers with a reviewer commit re-checks the new head and creates no writers", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["npm test"] }),
      "seed"
    );
    const taskPath = await writeTask(root, {
      id: "reviewer-commit",
      input: {},
    });
    let implementedHead;
    let reviewerHead;
    const runners = recordingRunners({
      implementation: async () => {
        git(repository, "checkout", "-q", "-b", "factory/reviewer-commit");
        implementedHead = await commitFile(repository, "a.txt", "a", "model");
        return { result: "implemented", head: implementedHead };
      },
      review: async (context) => {
        reviewerHead = await commitFile(repository, "b.txt", "b", "reviewer");
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: reviewerHead,
        };
      },
    });
    const writerRequests = [];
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
        createWriters: async (request) => {
          writerRequests.push(request);
          throw new Error("writers must not be created");
        },
        createPhaseRunner: runners.createPhaseRunner,
      }
    );

    assert.equal(code, 0);
    assert.deepEqual(writerRequests, []);
    assert.deepEqual(
      runners.phases
        .filter(({ context }) => !context.baseline)
        .map(({ phase, context }) =>
          phase === "checks" ? `checks@${context.head}` : phase
        ),
      [
        "implementation",
        `checks@${implementedHead}`,
        "review",
        `checks@${reviewerHead}`,
      ]
    );
    const saved = JSON.parse(
      await readFile(join(stateDir, "reviewer-commit.json"), "utf8")
    );
    assert.equal(saved.status, "human-review");
    assert.equal(saved.currentHead, reviewerHead);
    assert.deepEqual(saved.writerIdentity, { mode: "none", login: null });
    assert.equal(saved.report.status, "not-published");
    assert.match(
      saved.report.body,
      new RegExp(`Reviewer commit: ${reviewerHead}`)
    );
  }));

test("an explicit task with --repo reads .factory.json at the task's head, not at main", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["at-task-head"] }),
      "one"
    );
    await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["at-main"] }),
      "two"
    );
    const taskPath = await writeTask(root, {
      id: "explicit",
      input: { head },
    });
    const runners = recordingRunners({
      implementation: () => ({ result: "implemented", head }),
      review: (context) => ({
        result: "approved",
        reviewedHead: context.currentHead,
      }),
    });
    await runCli(
      [
        "run",
        "--task",
        taskPath,
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      { createPhaseRunner: runners.createPhaseRunner }
    );
    assert.deepEqual(runners.created, [{ checks: ["at-task-head"] }]);
    const saved = JSON.parse(
      await readFile(join(stateDir, "explicit.json"), "utf8")
    );
    assert.equal(saved.executionConfig.factoryConfigCommit, head);
  }));

test("an explicit task whose head is not in the repository fails with a clear message before any state or runner", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    await commitFile(repository, ".factory.json", '{"checks":["x"]}', "seed");
    const unknownHead = "9".repeat(40);
    const taskPath = await writeTask(root, {
      id: "unknown-head",
      input: { head: unknownHead },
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
        { createPhaseRunner: runners.createPhaseRunner }
      ),
      (error) => {
        assert.match(
          error.message,
          new RegExp(`Task head ${unknownHead} is not available`)
        );
        assert.doesNotMatch(error.message, /ls-tree/);
        return true;
      }
    );
    assert.deepEqual(runners.created, []);
    assert.equal(await exists(stateDir), false);
  }));

test("the setup commands from .factory.json reach the phase runner", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ setup: ["npm ci", "npm run build"], checks: ["npm test"] }),
      "seed"
    );
    const taskPath = await writeTask(root, {
      id: "with-setup",
      input: { head },
    });
    const runners = recordingRunners({
      implementation: () => ({ result: "implemented", head }),
      review: (context) => ({
        result: "approved",
        reviewedHead: context.currentHead,
      }),
    });
    await runCli(
      [
        "run",
        "--task",
        taskPath,
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      { createPhaseRunner: runners.createPhaseRunner }
    );
    assert.deepEqual(runners.setups, [["npm ci", "npm run build"]]);
  }));

test("a setup failure in the model sandbox exits 2 as checks-failed, with no model phase run", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ setup: ["npm ci"], checks: ["npm test"] }),
      "seed"
    );
    const taskPath = await writeTask(root, {
      id: "setup-red",
      input: { head },
    });
    const runners = recordingRunners({
      implementation: () => {
        throw Object.assign(new Error("Setup command failed"), {
          setupFailure: {
            command: "npm ci",
            exitCode: 1,
            timedOut: false,
            output: "",
          },
        });
      },
    });
    const code = await runCli(
      [
        "run",
        "--task",
        taskPath,
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      { createPhaseRunner: runners.createPhaseRunner }
    );
    assert.equal(code, 2);
    assert.deepEqual(
      runners.phases.map(({ phase }) => phase),
      ["implementation"]
    );
    const saved = JSON.parse(
      await readFile(join(stateDir, "setup-red.json"), "utf8")
    );
    assert.equal(saved.status, "checks-failed");
    assert.equal(saved.setupFailure.commit, head);
  }));

test("the fixture runner without --repo loads nothing", () =>
  withRoot(async ({ root, stateDir }) => {
    const taskPath = await writeTask(root, {
      id: "fixture",
      input: { head: "1".repeat(40) },
      outcomes: {
        implementation: [{ result: "implemented", head: "3".repeat(40) }],
        checks: [{ head: "3".repeat(40), result: "passed" }],
        review: [{ result: "approved" }],
      },
    });
    const result = spawnSync(
      process.execPath,
      [cli, "run", "--task", taskPath, "--state-dir", stateDir],
      { encoding: "utf8" }
    );
    assert.doesNotMatch(result.stderr, /factory\.json/);
    const saved = JSON.parse(
      await readFile(join(stateDir, "fixture.json"), "utf8")
    );
    assert.deepEqual(saved.executionConfig.checkCommands, []);
    assert.equal(saved.executionConfig.factoryConfigCommit, null);
  }));

async function checksFailedRun({ root, repository, stateDir }) {
  const head = await commitFile(
    repository,
    ".factory.json",
    factoryJson({ setup: ["make deps"], checks: ["from-file"] }),
    "seed"
  );
  const taskPath = await writeTask(root, {
    id: "resumable",
    input: { head },
  });
  // Checks fail on the head and on the baseline: pre-existing, so the run ends checks-failed unretried.
  const failing = recordingRunners({
    implementation: () => ({ result: "implemented", head }),
    checks: () => ({ result: "failed", findings: ["red"] }),
  });
  const args = [
    "run",
    "--task",
    taskPath,
    "--repo",
    repository,
    "--state-dir",
    stateDir,
  ];
  const code = await runCli(args, {
    createPhaseRunner: failing.createPhaseRunner,
  });
  assert.equal(code, 2);
  return { args, head, statePath: join(stateDir, "resumable.json") };
}

test("a recorded historical provider retains its alias without adding resolved identity or rewriting configuration", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    delete saved.executionConfig.modelSelection;
    saved.executionConfig.runner = "sandcastle";
    saved.executionConfig.model = "historical-alias";
    saved.executionConfig.provider = "codex";
    await writeFile(statePath, JSON.stringify(saved));
    const before = await readFile(statePath, "utf8");
    let created = false;
    assert.equal(
      await runCli([...args, "--runner", "sandcastle", "--resume-checks"], {
        createPhaseRunner: (options) => {
          created = true;
          assert.deepEqual(options.modelSelection, {
            provider: "codex",
            model: "historical-alias",
          });
          return { run: async () => ({ result: "failed", findings: ["red"] }) };
        },
      }),
      2
    );
    assert.equal(created, true);
    assert.deepEqual(
      JSON.parse(await readFile(statePath, "utf8")).executionConfig,
      JSON.parse(before).executionConfig
    );
  }));

test("legacy checks remain available but sandcastle and a replacement model cannot invent historical identity", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    delete saved.executionConfig.modelSelection;
    saved.executionConfig.runner = "sandcastle";
    saved.executionConfig.model = "old-alias";
    await writeFile(statePath, JSON.stringify(saved));
    const recovery = [...args, "--runner", "sandcastle", "--resume-checks"];
    const phases = [];
    let pass = false;
    const createPhaseRunner = (options) => {
      assert.equal(options.modelSelection, null);
      return {
        run: async (phase) => {
          phases.push(phase);
          return pass
            ? { result: "passed" }
            : { result: "failed", findings: ["red"] };
        },
      };
    };
    assert.equal(await runCli(recovery, { createPhaseRunner }), 2);
    assert.ok(phases.every((phase) => phase === "checks"));
    await assert.rejects(
      runCli([...recovery, "--model", "new-alias"], { createPhaseRunner }),
      /cannot establish history/
    );
    pass = true;
    assert.equal(await runCli(recovery, { createPhaseRunner }), 1);
    assert.ok(phases.every((phase) => phase === "checks"));
    const after = JSON.parse(await readFile(statePath, "utf8"));
    assert.match(after.error, /historical identity is unknown/);
    assert.equal(Object.hasOwn(after.executionConfig, "modelSelection"), false);
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: recovery uses saved selection on omission and refuses explicit mismatches before creating a runner`, () =>
    withRoot(async (environment) => {
      const { args, statePath } = await checksFailedRun(environment);
      const saved = JSON.parse(await readFile(statePath, "utf8"));
      saved.executionConfig.runner = "sandcastle";
      saved.executionConfig.model = "historical-alias";
      saved.executionConfig.modelSelection = {
        provider,
        model: "historical-alias",
      };
      await writeFile(statePath, JSON.stringify(saved));
      const before = await readFile(statePath, "utf8");
      let created = false;
      const createPhaseRunner = (options) => {
        created = true;
        assert.deepEqual(
          options.modelSelection,
          saved.executionConfig.modelSelection
        );
        return {
          run: async () => ({ result: "failed", findings: ["still red"] }),
        };
      };
      const recovery = [...args, "--runner", "sandcastle", "--resume-checks"];
      for (const override of [
        ["--provider", provider === "codex" ? "claude" : "codex"],
        ["--model", "replacement"],
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await assert.rejects(
          runCli([...recovery, ...override], { createPhaseRunner }),
          /Conflicting/
        );
        assert.equal(created, false);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        assert.equal(await readFile(statePath, "utf8"), before);
      }
      assert.equal(await runCli(recovery, { createPhaseRunner }), 2);
      assert.equal(created, true);
      assert.equal(
        await runCli(
          [...recovery, "--provider", provider, "--model", "historical-alias"],
          { createPhaseRunner }
        ),
        2
      );
      assert.deepEqual(
        JSON.parse(await readFile(statePath, "utf8")).executionConfig
          .modelSelection,
        { provider, model: "historical-alias" }
      );
    }));

test("--resume-checks uses the saved commands and does not re-read .factory.json", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    assert.deepEqual(saved.executionConfig.checkCommands, ["from-file"]);
    assert.deepEqual(saved.executionConfig.setupCommands, ["make deps"]);
    // Prove the saved list is the one used: it is not what the file says.
    saved.executionConfig.checkCommands = ["from-saved-state"];
    await writeFile(statePath, JSON.stringify(saved));

    const resumed = recordingRunners({
      review: (context) => ({
        result: "approved",
        reviewedHead: context.currentHead,
      }),
    });
    const code = await runCli([...args, "--resume-checks"], {
      createPhaseRunner: resumed.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(resumed.created, [{ checks: ["from-saved-state"] }]);
    assert.deepEqual(resumed.setups, [["make deps"]]);
  }));

test("--resume-checks on a saved independent run reopens its recorded repository and never falls back to the source", () =>
  withRoot(async (environment) => {
    const { args, statePath, head } = await checksFailedRun(environment);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    saved.runRepository = {
      version: 1,
      status: "initialized",
      repositoryPath: join(environment.root, "missing-run-repository"),
      currentHead: saved.currentHead,
      startingCommit: head,
    };
    await writeFile(statePath, JSON.stringify(saved));
    const before = await readFile(statePath, "utf8");

    const resumed = recordingRunners();
    const errors = [];
    const logError = console.error;
    console.error = (message) => errors.push(String(message));
    let code;
    try {
      code = await main([...args, "--resume-checks"], {
        coordinatorIdentity,
        createPhaseRunner: resumed.createPhaseRunner,
      });
    } catch (error) {
      errors.push(error.message);
    } finally {
      console.error = logError;
    }
    assert.notEqual(code, 0);
    assert.match(
      errors.join("\n"),
      /Run repository validation failed at .*missing-run-repository.*storage retained/
    );
    assert.deepEqual(resumed.phases, []);
    assert.equal(await readFile(statePath, "utf8"), before);
  }));

test("--resume-checks refuses a saved state from before setupCommands existed", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    delete saved.executionConfig.setupCommands;
    delete saved.executionConfig.factoryConfigCommit;
    await writeFile(statePath, JSON.stringify(saved));

    const resumed = recordingRunners();
    await assert.rejects(
      runCli([...args, "--resume-checks"], {
        createPhaseRunner: resumed.createPhaseRunner,
      }),
      /predates \.factory\.json/
    );
    assert.deepEqual(resumed.created, []);
  }));

test("--resume-checks refuses a saved state that records no check commands", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    delete saved.executionConfig.checkCommands;
    await writeFile(statePath, JSON.stringify(saved));

    const resumed = recordingRunners();
    await assert.rejects(
      runCli([...args, "--resume-checks"], {
        createPhaseRunner: resumed.createPhaseRunner,
      }),
      /records no check commands/
    );
    assert.deepEqual(resumed.created, []);
  }));

async function reviewPrEnvironment(body, { baseConfig }) {
  return withRoot(async ({ root, repository, stateDir }) => {
    const remote = join(root, "remote.git");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(repository, "remote", "add", "origin", remote);
    const shared = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["stale"] }),
      "one"
    );
    const baseTip = await commitFile(
      repository,
      ".factory.json",
      baseConfig,
      "base tip"
    );
    git(repository, "push", "-q", "origin", "main");
    // The source checkout's own main is stale; only origin has the base tip.
    git(repository, "reset", "-q", "--hard", shared);
    git(repository, "checkout", "-q", "-b", "factory/original");
    const prHead = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["pr-head"] }),
      "pr head"
    );
    git(repository, "push", "-q", "origin", "factory/original");
    git(repository, "checkout", "-q", "main");
    const writes = [];
    const write = (name) => async () => {
      writes.push(name);
      throw new Error(`unexpected write: ${name}`);
    };
    const pullRequest = {
      number: 7,
      url: "https://example.invalid/pull/7",
      draft: true,
      state: "open",
      branch: "factory/original",
      head: prHead,
      baseBranch: "main",
      body: `${runMarker("x")}\nbody`,
    };
    const tracker = {
      getPullRequest: async () => pullRequest,
      findPullRequest: write("findPullRequest"),
      createDraftPullRequest: write("createDraftPullRequest"),
      postReviewComment: write("postReviewComment"),
      markReady: write("markReady"),
    };
    const createWriters = async () => ({
      identity: { mode: "gh-fallback", login: null },
      tracker,
      publication: { git: {}, tracker },
      discussionReader: async () => [],
      report: { local: true },
    });
    const taskPath = await writeTask(root, {
      id: "review-7",
      input: {},
    });
    await body({
      args: [
        "run",
        "--task",
        taskPath,
        "--review-pr",
        "7",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      createWriters,
      writes,
      stateDir,
      baseTip,
      branchPoint: shared,
      prHead,
    });
  });
}

for (const provider of ["codex", "claude"])
  test(`${provider}: fresh PR-head review resolves its own selection and retains it through review`, () =>
    reviewPrEnvironment(
      async ({ args, createWriters, stateDir, prHead }) => {
        const selection = { provider, model: "review-alias" };
        const phases = [];
        const code = await runCli(
          [
            ...args,
            "--runner",
            "sandcastle",
            "--provider",
            provider,
            "--model",
            "review-alias",
          ],
          {
            createWriters,
            createPhaseRunner(options) {
              assert.deepEqual(options.modelSelection, selection);
              return {
                async run(phase, context) {
                  phases.push(phase);
                  if (phase === "checks") return { result: "passed" };
                  assert.deepEqual(context.modelSelection, selection);
                  assert.equal(context.currentHead, prHead);
                  return {
                    result: "question",
                    questions: ["Review decision?"],
                  };
                },
              };
            },
          }
        );
        assert.equal(code, 3);
        assert.deepEqual(phases, ["checks", "review"]);
        const saved = JSON.parse(
          await readFile(join(stateDir, "review-7.json"), "utf8")
        );
        assert.deepEqual(saved.executionConfig.modelSelection, selection);
      },
      { baseConfig: factoryJson({ checks: ["base-check"] }) }
    ));

test("--review-pr takes its commands from the base branch tip on origin, and checks the PR head", () =>
  reviewPrEnvironment(
    async ({
      args,
      createWriters,
      writes,
      stateDir,
      baseTip,
      branchPoint,
      prHead,
    }) => {
      const runners = recordingRunners({
        checks: () => ({ result: "failed", findings: ["red"] }),
      });
      await runCli(args, {
        createWriters,
        createPhaseRunner: runners.createPhaseRunner,
      });
      assert.deepEqual(runners.created, [{ checks: ["base-check"] }]);
      const checks = runners.phases.find(({ phase }) => phase === "checks");
      assert.equal(checks.context.currentHead, prHead);
      const saved = JSON.parse(
        await readFile(join(stateDir, "review-7.json"), "utf8")
      );
      assert.deepEqual(saved.executionConfig.checkCommands, ["base-check"]);
      assert.equal(saved.executionConfig.factoryConfigCommit, baseTip);
      assert.equal(saved.startingCommit, prHead);
      // The review compares against the merge-base with the fetched base tip, wired through the CLI.
      assert.deepEqual(
        {
          targetBranch: saved.pullRequestReview.targetBranch,
          targetTip: saved.pullRequestReview.targetTip,
          mergeBase: saved.pullRequestReview.mergeBase,
          head: saved.pullRequestReview.head,
          diffEmpty: saved.pullRequestReview.diffEmpty,
        },
        {
          targetBranch: "main",
          targetTip: baseTip,
          mergeBase: branchPoint,
          head: prHead,
          diffEmpty: false,
        }
      );
      assert.equal(checks.context.reviewBase, branchPoint);
      assert.deepEqual(writes, []);
    },
    { baseConfig: factoryJson({ checks: ["base-check"] }) }
  ));

test("--review-pr with an invalid config at the base tip makes no GitHub write and no state", () =>
  reviewPrEnvironment(
    async ({ args, createWriters, writes, stateDir }) => {
      const runners = recordingRunners();
      await assert.rejects(
        runCli(args, {
          createWriters,
          createPhaseRunner: runners.createPhaseRunner,
        }),
        /\.factory\.json at .{7}: not valid JSON/
      );
      assert.deepEqual(runners.created, []);
      assert.deepEqual(writes, []);
      assert.equal(await exists(stateDir), false);
    },
    { baseConfig: "{ nope" }
  ));

test("--review-pr whose pull request head is neither local nor fetchable from origin fails with a clear message before any state or runner", () =>
  reviewPrEnvironment(
    async ({ args, createWriters, writes, stateDir }) => {
      const missingHead = "9".repeat(40);
      const runners = recordingRunners();
      await assert.rejects(
        runCli(args, {
          createWriters: async (options) => {
            const writers = await createWriters(options);
            return {
              ...writers,
              tracker: {
                ...writers.tracker,
                getPullRequest: async (number) => ({
                  ...(await writers.tracker.getPullRequest(number)),
                  head: missingHead,
                }),
              },
            };
          },
          createPhaseRunner: runners.createPhaseRunner,
        }),
        new RegExp(
          `Pull request head ${missingHead} is not available in .* and could not be fetched from origin`
        )
      );
      assert.deepEqual(runners.created, []);
      assert.deepEqual(writes, []);
      assert.equal(await exists(stateDir), false);
    },
    { baseConfig: factoryJson({ checks: ["base-check"] }) }
  ));
