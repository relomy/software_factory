// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import {
  commitFile,
  factoryJson,
  recordingRunners,
  runCli,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import type { RunnerArguments } from "./cli-config-fixtures.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import type { RunRecord } from "./run-record.ts";
import {
  readJson,
  readRecord,
  recordAt,
  valueAt,
} from "../scripts/test-support/json-reader.ts";

async function checksFailedRun(
  {
    root,
    repository,
    stateDir,
  }: {
    root: string;
    repository: string;
    stateDir: string;
  },
  { handoff }: { handoff?: unknown } = {},
) {
  const head = await commitFile(
    repository,
    ".factory.json",
    factoryJson({ setup: ["make deps"], checks: ["from-file"], handoff }),
    "seed",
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
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    delete config.modelSelection;
    config.runner = "sandcastle";
    config.model = "historical-alias";
    config.provider = "codex";
    await writeFile(statePath, JSON.stringify(saved));
    const before = await readFile(statePath, "utf8");
    let created = false;
    assert.equal(
      await runCli([...args, "--runner", "sandcastle", "--resume-checks"], {
        createPhaseRunner: async (options: RunnerArguments[0]) => {
          created = true;
          assert.deepEqual(options.modelSelection, {
            provider: "codex",
            model: "historical-alias",
          });
          return { run: async () => ({ result: "failed", findings: ["red"] }) };
        },
      }),
      2,
    );
    assert.equal(created, true);
    assert.deepEqual(
      valueAt(readJson(await readFile(statePath, "utf8")), "executionConfig"),
      valueAt(readJson(before), "executionConfig"),
    );
  }));

test("legacy checks remain available but sandcastle and a replacement model cannot invent historical identity", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    delete config.modelSelection;
    config.runner = "sandcastle";
    config.model = "old-alias";
    await writeFile(statePath, JSON.stringify(saved));
    const recovery = [...args, "--runner", "sandcastle", "--resume-checks"];
    const phases: string[] = [];
    let pass = false;
    const createPhaseRunner = async (options: RunnerArguments[0]) => {
      assert.equal(options.modelSelection, null);
      return {
        run: async (phase: string) => {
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
      /cannot establish history/,
    );
    pass = true;
    assert.equal(await runCli(recovery, { createPhaseRunner }), 1);
    assert.ok(phases.every((phase) => phase === "checks"));
    const after = readJson(await readFile(statePath, "utf8"));
    assert.match(
      String(valueAt(after, "error")),
      /historical identity is unknown/,
    );
    assert.equal(
      Object.hasOwn(recordAt(after, "executionConfig"), "modelSelection"),
      false,
    );
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: recovery uses saved selection on omission and refuses explicit mismatches before creating a runner`, () =>
    withRoot(async (environment) => {
      const { args, statePath } = await checksFailedRun(environment);
      const saved = readRecord(await readFile(statePath, "utf8"));
      const config = recordAt(saved, "executionConfig");
      config.runner = "sandcastle";
      config.model = "historical-alias";
      config.modelSelection = {
        provider,
        model: "historical-alias",
      };
      await writeFile(statePath, JSON.stringify(saved));
      const before = await readFile(statePath, "utf8");
      let created = false;
      const createPhaseRunner = async (options: RunnerArguments[0]) => {
        created = true;
        assert.deepEqual(options.modelSelection, config.modelSelection);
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
          /Conflicting/,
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
          { createPhaseRunner },
        ),
        2,
      );
      assert.deepEqual(
        valueAt(
          readJson(await readFile(statePath, "utf8")),
          "executionConfig",
          "modelSelection",
        ),
        { provider, model: "historical-alias" },
      );
    }));

test("recovery keeps the saved selection and its source when the workflow passes both credential flags", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    config.runner = "sandcastle";
    config.model = "gpt-6.1-terra";
    config.modelSelection = {
      provider: "codex",
      model: "gpt-6.1-terra",
    };
    config.modelSelectionSource = "request footer";
    config.authDirectory = "/private/codex-home";
    await writeFile(statePath, JSON.stringify(saved));
    let given: RunnerArguments[0] | undefined;
    const code = await runCli(
      [
        ...args,
        "--runner",
        "sandcastle",
        "--resume-checks",
        "--codex-home",
        "/private/codex-home",
        "--claude-token-file",
        "/private/token",
      ],
      {
        createPhaseRunner: async (options: RunnerArguments[0]) => {
          given = options;
          return {
            run: async () => ({ result: "failed", findings: ["red"] }),
          };
        },
      },
    );
    assert.equal(code, 2);
    assert.equal(given?.claudeTokenFile, undefined);
    const after = readJson(await readFile(statePath, "utf8"));
    assert.deepEqual(
      valueAt(after, "executionConfig", "modelSelection"),
      config.modelSelection,
    );
    assert.equal(
      valueAt(after, "executionConfig", "modelSelectionSource"),
      "request footer",
    );
  }));

test("--resume-checks uses the saved commands and does not re-read .factory.json", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    assert.deepEqual(config.checkCommands, ["from-file"]);
    assert.deepEqual(config.setupCommands, ["make deps"]);
    // Prove the saved list is the one used: it is not what the file says.
    config.checkCommands = ["from-saved-state"];
    await writeFile(statePath, JSON.stringify(saved));

    const resumed = recordingRunners({
      review: (context) => ({
        result: "reviewed",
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

const approving = () =>
  recordingRunners({
    review: (context) => ({
      result: "reviewed",
      reviewedHead: context.currentHead,
    }),
  });

test("the handoff rules are read at the starting commit, saved with the run and kept on resume", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment, {
      handoff: { lineLimit: 7, sensitivePaths: [".github/**"] },
    });
    const rules = {
      lineLimit: 7,
      lintConfigPaths: [],
      sensitivePaths: [".github/**"],
    };
    const savedRules = async (): Promise<unknown> =>
      valueAt(
        readJson(await readFile(statePath, "utf8")),
        "executionConfig",
        "handoff",
      );
    assert.deepEqual(await savedRules(), rules);
    await commitFile(
      environment.repository,
      ".factory.json",
      factoryJson({ checks: ["later"], handoff: { lineLimit: 999 } }),
      "widen the fast lane",
    );

    const code = await runCli([...args, "--resume-checks"], {
      createPhaseRunner: approving().createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(await savedRules(), rules);
  }));

test("--resume-checks still accepts a state saved before the handoff rules were recorded", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    delete config.handoff;
    await writeFile(statePath, JSON.stringify(saved));

    const code = await runCli([...args, "--resume-checks"], {
      createPhaseRunner: approving().createPhaseRunner,
    });
    assert.equal(code, 0);
  }));

test("--resume-checks on a saved independent run reopens its recorded repository and never falls back to the source", () =>
  withRoot(async (environment) => {
    const { args, statePath, head } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    saved.runRepository = {
      version: 1,
      status: "initialized",
      repositoryPath: join(environment.root, "missing-run-repository"),
      currentHead: saved.currentHead,
      startingCommit: head,
      taskRef: `refs/heads/factory/${String(saved.taskId)}`,
    };
    await writeFile(statePath, JSON.stringify(saved));
    const before = await readFile(statePath, "utf8");

    const resumed = recordingRunners();
    const errors: string[] = [];
    const logError = console.error;
    console.error = (message) => errors.push(String(message));
    let code;
    try {
      const deps = {
        coordinatorIdentity,
        createPhaseRunner: resumed.createPhaseRunner,
      };
      code = await main([...args, "--resume-checks"], deps);
    } catch (error) {
      errors.push((error as Error).message);
    } finally {
      console.error = logError;
    }
    assert.notEqual(code, 0);
    assert.match(
      errors.join("\n"),
      /Run repository validation failed at .*missing-run-repository.*storage retained/,
    );
    assert.deepEqual(resumed.phases, []);
    assert.equal(await readFile(statePath, "utf8"), before);
  }));

test("--resume-checks refuses a saved state from before setupCommands existed", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    delete config.setupCommands;
    delete config.factoryConfigCommit;
    await writeFile(statePath, JSON.stringify(saved));

    const resumed = recordingRunners();
    await assert.rejects(
      runCli([...args, "--resume-checks"], {
        createPhaseRunner: resumed.createPhaseRunner,
      }),
      /predates \.factory\.json/,
    );
    assert.deepEqual(resumed.created, []);
  }));

test("--resume-checks refuses a saved state that records no check commands", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    const config = recordAt(saved, "executionConfig");
    delete config.checkCommands;
    await writeFile(statePath, JSON.stringify(saved));

    const resumed = recordingRunners();
    await assert.rejects(
      runCli([...args, "--resume-checks"], {
        createPhaseRunner: resumed.createPhaseRunner,
      }),
      /records no check commands/,
    );
    assert.deepEqual(resumed.created, []);
  }));

test("a resumed run records its own times, not the ones its saved run holds", () =>
  withRoot(async (environment) => {
    const { args, statePath } = await checksFailedRun(environment);
    const saved = readRecord(await readFile(statePath, "utf8"));
    saved.timing = {
      requestedAt: "2020-01-01T00:00:00.000Z",
      startedAt: "2020-01-01T01:00:00.000Z",
    };
    await writeFile(statePath, JSON.stringify(saved));
    const written: RunRecord[] = [];
    await runCli([...args, "--resume-checks"], {
      env: {},
      createPhaseRunner: async () => ({
        run: async () => ({ result: "failed", findings: ["red"] }),
      }),
      writeRunRecord: async (record) => {
        written.push(record);
      },
    });
    const [record] = written;
    assert.ok(record);
    assert.equal(record.queuedSeconds, null);
    assert.ok(record.runSeconds !== null && record.runSeconds < 600);
  }));
