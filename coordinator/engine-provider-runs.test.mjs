import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.ts";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

for (const provider of ["codex", "claude"])
  test(`${provider}: implementation, check correction, review correction and final review retain one saved requested alias`, async () => {
    const stateDirectory = await mkdtemp(
      join(tmpdir(), "factory-selection-test-"),
    );
    const selection = { provider, model: "current-alias" };
    const phases = [];
    let corrections = 0;
    try {
      const state = await runTask(
        task,
        {
          async run(phase, context) {
            if (phase === "checks")
              return context.head === "2".repeat(40)
                ? { result: "failed", findings: ["introduced failure"] }
                : { result: "passed" };
            phases.push(phase);
            assert.deepEqual(context.modelSelection, selection);
            const saved = JSON.parse(
              await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
            );
            assert.deepEqual(saved.executionConfig.modelSelection, selection);
            if (phase === "implementation") return implemented("2".repeat(40));
            if (phase === "correction")
              return implemented(String(3 + corrections++).repeat(40));
            return context.currentHead === "3".repeat(40)
              ? {
                  result: "blocking",
                  reviewedHead: context.currentHead,
                  findings: ["review finding"],
                }
              : { result: "approved", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          executionConfig: {
            runner: "sandcastle",
            model: "current-alias",
            modelSelection: selection,
            checkCommands: ["true"],
          },
        },
      );
      assert.equal(state.status, "human-review");
      assert.deepEqual(phases, [
        "implementation",
        "correction",
        "review",
        "correction",
        "review",
      ]);
      assert.match(
        buildRunReport(state),
        new RegExp(`Requested model: ${provider} / current-alias`),
      );
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

for (const provider of ["codex", "claude"])
  test(`${provider}: a phase failure records the failing phase and error in the run state`, async () => {
    const stateDirectory = await mkdtemp(
      join(tmpdir(), "factory-failed-phase-test-"),
    );
    try {
      await assert.rejects(
        selectedTask(
          provider,
          task,
          {
            async run() {
              throw new Error(
                'Agent sandbox preflight probe "git status" failed',
              );
            },
          },
          stateDirectory,
          { coordinatorIdentity },
        ),
        /preflight probe/,
      );
      const saved = JSON.parse(
        await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
      );
      assert.equal(saved.status, "failed");
      assert.deepEqual(saved.executionConfig.modelSelection, {
        provider,
        model: "explicit-alias",
      });
      assert.equal(saved.currentHead, task.input.head);
      assert.equal(saved.publication, undefined);
      assert.equal(saved.failedPhase, "implementation");
      assert.match(saved.error, /preflight probe "git status" failed/);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });
