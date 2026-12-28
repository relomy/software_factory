import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PhaseContext } from "./run-task-types.ts";
import { runTask } from "./engine.ts";
import {
  task,
  coordinatorIdentity,
  implemented,
  abortedAtFailingChecks,
} from "./engine-fixtures.ts";

test("checks-only resume applies bounded check corrections before review", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const initialHead = "5".repeat(40);
  const correctedHead = "6".repeat(40);
  const aborted = abortedAtFailingChecks();
  try {
    await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation") return implemented(initialHead);
          if (context.baseline) return { result: "passed" };
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal },
    );

    const resumedCalls: string[] = [];
    const completed = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (context.baseline) return { result: "passed" };
          resumedCalls.push(phase);
          if (phase === "checks") {
            return resumedCalls.filter((name) => name === "checks").length === 1
              ? { result: "failed", findings: ["check-01 ruff failed"] }
              : { result: "passed" };
          }
          if (phase === "correction") {
            assert.deepEqual(context.findings, [
              "[introduced] check-01 ruff failed",
            ]);
            return implemented(correctedHead);
          }
          assert.equal(phase, "review");
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { resumeChecks: true, coordinatorIdentity },
    );

    assert.equal(completed.status, "human-review");
    assert.equal(completed.currentHead, correctedHead);
    assert.equal(completed.correctionCycles, 1);
    assert.deepEqual(resumedCalls, [
      "checks",
      "correction",
      "checks",
      "review",
    ]);
    assert.equal(
      completed.history.some(
        (entry) =>
          entry.phase === "implementation" && entry.status === "completed",
      ),
      true,
    );
    assert.equal(
      completed.history.filter((entry) => entry.phase === "implementation")
        .length,
      1,
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume stops after two check correction cycles", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const aborted = abortedAtFailingChecks();
  try {
    await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation") return implemented("7".repeat(40));
          if (context.baseline) return { result: "passed" };
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal },
    );

    let nextHead = 8;
    const calls: string[] = [];
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (context.baseline) return { result: "passed" };
          calls.push(phase);
          if (phase === "checks")
            return { result: "failed", findings: ["still failing"] };
          assert.equal(phase, "correction");
          const head = String(nextHead).repeat(40);
          nextHead += 1;
          return implemented(head);
        },
      },
      stateDirectory,
      { resumeChecks: true, coordinatorIdentity },
    );

    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 2);
    assert.deepEqual(calls, [
      "checks",
      "correction",
      "checks",
      "correction",
      "checks",
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
