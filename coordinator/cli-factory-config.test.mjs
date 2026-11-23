// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import {
  commitFile,
  exists,
  factoryJson,
  recordingRunners,
  reviewPrEnvironment,
  runCli,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";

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
