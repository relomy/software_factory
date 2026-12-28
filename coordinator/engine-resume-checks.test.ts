import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

// The parts of the saved run this file reads.
interface SavedRun {
  history: { phase: string; evidence: { path: string }[] }[];
  reviewedHeads: { head: string }[];
  inputIdentity: unknown;
  checkAttempts: { attempt: number; result: string; diagnostics: unknown }[];
  events: { type: string; intervention?: string }[];
}

const isSavedRun = (value: unknown): value is SavedRun =>
  isRecord(value) &&
  Array.isArray(value.history) &&
  Array.isArray(value.reviewedHeads) &&
  Array.isArray(value.checkAttempts) &&
  Array.isArray(value.events);

// The input tokens of the first iteration of a saved evidence file.
const inputTokensOf = (evidence: unknown) => {
  assert.ok(isRecord(evidence) && isRecord(evidence.returned));
  const iteration: unknown = Array.isArray(evidence.returned.iterations)
    ? evidence.returned.iterations[0]
    : undefined;
  assert.ok(isRecord(iteration) && isRecord(iteration.usage));
  return iteration.usage.inputTokens;
};

test("checks-only resume continues the saved head into independent review", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const implementedHead = "3".repeat(40);
  const firstCalls: string[] = [];
  const aborted = abortedAtFailingChecks();
  try {
    const failed = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          // The starting commit passes, so the failure below is attributed as introduced.
          if (context.baseline) return { result: "passed" };
          firstCalls.push(phase);

          if (phase === "implementation") return implemented(implementedHead);
          await context.captureEvidence?.({
            returnedState: "available",
            returned: {
              stdout: "attempt one",
              iterations: [{ usage: { inputTokens: 8, outputTokens: 3 } }],
            },
          });
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
            diagnostics: ["attempt-1.stdout"],
          });
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal },
    );

    assert.equal(failed.status, "checks-failed");
    assert.deepEqual(firstCalls, ["implementation", "checks"]);

    const resumedCalls: string[] = [];
    const completed = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          resumedCalls.push(phase);
          if (phase === "checks") {
            await context.captureEvidence?.({
              returnedState: "available",
              returned: {
                stdout: "attempt two",
                iterations: [{ usage: { inputTokens: 9, outputTokens: 4 } }],
              },
            });
            return { result: "passed", diagnostics: ["attempt-2.stdout"] };
          }
          assert.equal(phase, "review");
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      {
        resumeChecks: true,
        coordinatorIdentity,
        intervention: "corrected isolated check path",
      },
    );

    assert.equal(completed.status, "human-review");
    assert.equal(completed.currentHead, implementedHead);
    assert.deepEqual(resumedCalls, ["checks", "review"]);
    const saved = readJson(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
    assert.ok(isSavedRun(saved));
    assert.equal(
      saved.history.filter((entry) => entry.phase === "implementation").length,
      1,
    );
    const [firstReviewed] = saved.reviewedHeads;
    assert.ok(firstReviewed);
    assert.equal(firstReviewed.head, implementedHead);
    assert.deepEqual(saved.inputIdentity, {
      head: task.input.head,
      title: task.title,
      request: task.request,
    });
    assert.deepEqual(Object.keys(firstReviewed).sort(), ["head", "resultHead"]);
    assert.deepEqual(
      saved.checkAttempts.map(({ attempt, result }) => ({ attempt, result })),
      [
        { attempt: 1, result: "failed" },
        { attempt: 2, result: "passed" },
      ],
    );
    assert.deepEqual(
      saved.checkAttempts.map(({ diagnostics }) => diagnostics),
      [["attempt-1.stdout"], ["attempt-2.stdout"]],
    );
    const checkEvidence = saved.history
      .filter((entry) => entry.phase === "checks")
      .map((entry) => entry.evidence[0]);
    assert.equal(checkEvidence.length, 2);
    assert.ok(checkEvidence[0] && checkEvidence[1]);
    assert.notEqual(checkEvidence[0].path, checkEvidence[1].path);
    assert.equal(
      inputTokensOf(
        readJson(
          await readFile(join(stateDirectory, checkEvidence[1].path), "utf8"),
        ),
      ),
      9,
    );
    assert.deepEqual(
      saved.events.map(({ type }) => type),
      ["task-started", "resume"],
    );
    assert.equal(
      saved.events[1]?.intervention,
      "corrected isolated check path",
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("checks-only resume rejects changed task content even when the Git object id matches", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-test-"));
  const aborted = abortedAtFailingChecks();
  try {
    await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation") return implemented("3".repeat(40));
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

    let calls = 0;
    await assert.rejects(
      runTask(
        { ...task, request: "A changed request with the same Git revision." },
        {
          async run() {
            calls += 1;
            return { result: "passed" };
          },
        },
        stateDirectory,
        { resumeChecks: true, coordinatorIdentity },
      ),
      /matching task identity/,
    );
    assert.equal(calls, 0);
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            calls += 1;
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          resumeChecks: true,
          coordinatorIdentity: {
            commit: "b".repeat(40),
            dirty: false,
            dirtyDigest: null,
          },
        },
      ),
      /matching task identity/,
    );
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            calls += 1;
            return { result: "passed" };
          },
        },
        stateDirectory,
        {
          resumeChecks: true,
          coordinatorIdentity,
          executionConfig: {
            runner: "sandcastle",
            model: "gpt-6-luna",
            checkCommands: ["uv run --locked pytest"],
          },
        },
      ),
      /matching task identity/,
    );
    assert.equal(calls, 0);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
