import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PhaseContext } from "./run-task-types.ts";
import { selectedTask } from "./model-selection-fixtures.ts";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

// The model selection a saved run carries in its execution config.
const savedSelection = (saved: Record<string, unknown>) => {
  assert.ok(isRecord(saved.executionConfig));
  return saved.executionConfig.modelSelection;
};

// A finished run, checked before the report reads it.
const isReportState = (value: unknown): value is RunReportState =>
  isRecord(value) &&
  typeof value.taskId === "string" &&
  Array.isArray(value.history);

for (const provider of ["codex", "claude"])
  test(`${provider}: implementation, check correction and final review retain one saved requested alias`, async () => {
    const stateDirectory = await mkdtemp(
      join(tmpdir(), "factory-selection-test-"),
    );
    const selection = { provider, model: "current-alias" };
    const phases: string[] = [];
    let corrections = 0;
    try {
      const state = await runTask(
        task,
        {
          async run(phase: string, context: PhaseContext) {
            if (phase === "checks")
              return context.head === "2".repeat(40)
                ? { result: "failed", findings: ["introduced failure"] }
                : { result: "passed" };
            phases.push(phase);
            assert.deepEqual(context.modelSelection, selection);
            const saved = readJson(
              await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
            );
            assert.ok(isRecord(saved));
            assert.deepEqual(savedSelection(saved), selection);
            if (phase === "implementation") return implemented("2".repeat(40));
            if (phase === "correction")
              return implemented(String(3 + corrections++).repeat(40));
            return { result: "reviewed", reviewedHead: context.currentHead };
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
      assert.deepEqual(phases, ["implementation", "correction", "review"]);
      assert.ok(isReportState(state));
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
      const saved = readJson(
        await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
      );
      assert.ok(isRecord(saved) && typeof saved.error === "string");
      assert.equal(saved.status, "failed");
      assert.deepEqual(savedSelection(saved), {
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
