import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  commitFile,
  exists,
  factoryJson,
  recordingRunners,
  runCli,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  readJson,
  stringAt,
  valueAt,
} from "../scripts/test-support/json-reader.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

test("--no-writers with a reviewer commit re-checks the new head and creates no writers", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["npm test"] }),
      "seed",
    );
    const taskPath = await writeTask(root, {
      id: "reviewer-commit",
      input: {},
    });
    let implementedHead: string | undefined;
    let reviewerHead: string | undefined;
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
    const writerRequests: unknown[] = [];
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
      },
    );

    assert.equal(code, 0);
    assert.deepEqual(writerRequests, []);
    assert.deepEqual(
      runners.phases
        .filter(({ context }) => !context.baseline)
        .map(({ phase, context }) =>
          phase === "checks" ? `checks@${context.head}` : phase,
        ),
      [
        "implementation",
        `checks@${implementedHead}`,
        "review",
        `checks@${reviewerHead}`,
      ],
    );
    const saved = readJson(
      await readFile(join(stateDir, "reviewer-commit.json"), "utf8"),
    );
    assert.equal(valueAt(saved, "status"), "human-review");
    assert.equal(valueAt(saved, "currentHead"), reviewerHead);
    assert.deepEqual(valueAt(saved, "writerIdentity"), {
      mode: "none",
      login: null,
    });
    assert.equal(valueAt(saved, "report", "status"), "not-published");
    assert.match(
      stringAt(saved, "report", "body"),
      new RegExp(`Reviewer commit: ${reviewerHead}`),
    );
  }));

test("an explicit task with --repo reads .factory.json at the task's head, not at main", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["at-task-head"] }),
      "one",
    );
    await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["at-main"] }),
      "two",
    );
    const taskPath = await writeTask(root, {
      id: "explicit",
      input: { head },
    });
    const runners = recordingRunners({
      implementation: () => ({ result: "implemented", head }),
      review: (context) => ({
        result: "reviewed",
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
      { createPhaseRunner: runners.createPhaseRunner },
    );
    assert.deepEqual(runners.created, [{ checks: ["at-task-head"] }]);
    const saved = readJson(
      await readFile(join(stateDir, "explicit.json"), "utf8"),
    );
    assert.equal(
      valueAt(saved, "executionConfig", "factoryConfigCommit"),
      head,
    );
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
        { createPhaseRunner: runners.createPhaseRunner },
      ),
      (error: Error) => {
        assert.match(
          error.message,
          new RegExp(`Task head ${unknownHead} is not available`),
        );
        assert.doesNotMatch(error.message, /ls-tree/);
        return true;
      },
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
      "seed",
    );
    const taskPath = await writeTask(root, {
      id: "with-setup",
      input: { head },
    });
    const runners = recordingRunners({
      implementation: () => ({ result: "implemented", head }),
      review: (context) => ({
        result: "reviewed",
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
      { createPhaseRunner: runners.createPhaseRunner },
    );
    assert.deepEqual(runners.setups, [["npm ci", "npm run build"]]);
  }));

test("a setup failure in the model sandbox exits 2 as checks-failed, with no model phase run", () =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ setup: ["npm ci"], checks: ["npm test"] }),
      "seed",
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
      { createPhaseRunner: runners.createPhaseRunner },
    );
    assert.equal(code, 2);
    assert.deepEqual(
      runners.phases.map(({ phase }) => phase),
      ["implementation"],
    );
    const saved = readJson(
      await readFile(join(stateDir, "setup-red.json"), "utf8"),
    );
    assert.equal(valueAt(saved, "status"), "checks-failed");
    assert.equal(valueAt(saved, "setupFailure", "commit"), head);
  }));

test("the fixture runner without --repo loads nothing", () =>
  withRoot(async ({ root, stateDir }) => {
    const taskPath = await writeTask(root, {
      id: "fixture",
      input: { head: "1".repeat(40) },
      outcomes: {
        implementation: [{ result: "implemented", head: "3".repeat(40) }],
        checks: [{ head: "3".repeat(40), result: "passed" }],
        review: [{ result: "reviewed" }],
      },
    });
    const result = spawnSync(
      process.execPath,
      [cli, "run", "--task", taskPath, "--state-dir", stateDir],
      { encoding: "utf8" },
    );
    assert.doesNotMatch(result.stderr, /factory\.json/);
    const saved = readJson(
      await readFile(join(stateDir, "fixture.json"), "utf8"),
    );
    assert.deepEqual(valueAt(saved, "executionConfig", "checkCommands"), []);
    assert.equal(
      valueAt(saved, "executionConfig", "factoryConfigCommit"),
      null,
    );
  }));
