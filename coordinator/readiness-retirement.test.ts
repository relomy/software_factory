import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { main } from "./cli.ts";
import { runTask, loadTask } from "./engine.ts";
import { FixturePhaseRunner } from "./fixture-runner.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
const root = process.cwd();
test("run --task fixture exits with its review question and saves no readiness mode", async () => {
  const directory = await mkdtemp(join(tmpdir(), "retirement-cli-fixture-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "coordinator/cli.ts",
        "run",
        "--task",
        "coordinator/fixtures/human-question.json",
        "--state-dir",
        directory,
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 3, result.stderr);
    const summary = readJson(result.stdout);
    assert.ok(isRecord(summary));
    assert.equal(summary.status, "needs-human");
    assert.deepEqual(summary.questions, [
      "Which of these two fixture behaviors is intended?",
    ]);
    const saved = readJson(
      await readFile(join(directory, "fixture-human-question.json"), "utf8"),
    );
    assert.ok(isRecord(saved));
    assert.ok(Array.isArray(saved.history) && isRecord(saved.history[0]));
    assert.equal(saved.history[0].phase, "implementation");
    assert.ok(isRecord(saved.executionConfig));
    assert.equal(Object.hasOwn(saved.executionConfig, "readinessOnly"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test("CLI refuses a saved readiness parent before constructing a runner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "retirement-cli-"));
  try {
    const taskPath = join(dir, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ id: "parent", input: { head: "a".repeat(40) } }),
    );
    const saved = JSON.stringify({
      taskId: "parent",
      status: "failed",
      executionConfig: { readinessOnly: true },
    });
    const statePath = join(dir, "parent.json");
    await writeFile(statePath, saved);
    await assert.rejects(
      main(["run", "--task", taskPath, "--state-dir", dir, "--resume-checks"], {
        createPhaseRunner: () =>
          assert.fail("must refuse before creating a runner"),
      }),
      /readiness.*(new run|abandon)/i,
    );
    assert.equal(await readFile(statePath, "utf8"), saved);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("task fixture begins at implementation and retains the review question", async () => {
  const dir = await mkdtemp(join(tmpdir(), "retirement-"));
  try {
    const task = await loadTask(
      join(root, "coordinator/fixtures/human-question.json"),
    );
    const state = await runTask(task, new FixturePhaseRunner(), dir, {
      coordinatorIdentity: { commit: "a" },
    });
    assert.equal(state.history[0]?.phase, "implementation");
    assert.ok(state.history.every((x) => x.phase !== "readiness"));
    assert.equal(state.status, "needs-human");
    assert.deepEqual(state.questions, [
      "Which of these two fixture behaviors is intended?",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
for (const mode of ["legacy", "parent", "changed"])
  test(`checks resume ${mode}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "retirement-"));
    try {
      const task = { id: "legacy", input: { head: "a".repeat(40) } };
      const config = { runner: "fixture", checkCommands: [] };
      const identity = { commit: "a" };
      const state = {
        taskId: task.id,
        status: "checks-failed",
        inputIdentity: { head: task.input.head, title: null, request: null },
        coordinatorIdentity: identity,
        executionConfig: { ...config, readinessOnly: mode === "parent" },
        currentHead: task.input.head,
        startingCommit: task.input.head,
        correctionCycles: 0,
        reviewedHeads: [],
        checkAttempts: [],
        events: [],
        history: [
          {
            phase: "checks",
            status: "completed",
            result: { result: "failed" },
          },
        ],
      };
      const path = join(dir, "legacy.json");
      await writeFile(path, JSON.stringify(state));
      const runner = {
        async run(phase: string, context: { currentHead: string }) {
          assert.notEqual(mode, "parent");
          return phase === "checks"
            ? { result: "passed" }
            : { result: "reviewed", reviewedHead: context.currentHead };
        },
      };
      const run = () =>
        runTask(task, runner, dir, {
          resumeChecks: true,
          coordinatorIdentity: identity,
          executionConfig:
            mode === "changed"
              ? { ...config, checkCommands: ["different"] }
              : config,
        });
      if (mode === "legacy") assert.equal((await run()).status, "human-review");
      else {
        const before = await readFile(path, "utf8");
        await assert.rejects(
          run(),
          mode === "parent"
            ? /readiness.*(new run|abandon)/i
            : /matching task identity/,
        );
        assert.equal(await readFile(path, "utf8"), before);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
