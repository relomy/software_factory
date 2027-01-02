import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHECKS_FAILED_KIND_BASIS } from "./checks-failed-kind.ts";
import { describeEndedRun } from "./cli-output.ts";
import type { EndedRecord } from "./cli-output.ts";
import {
  abortedAtFailingChecks,
  coordinatorIdentity,
  implemented,
  task,
} from "./engine-fixtures.ts";
import { runTask } from "./engine.ts";
import { isRecord } from "./json-record.ts";
import {
  exitCodeOf,
  FAULT_KIND_LIST,
  readRunOutcome,
  REASON_KIND_LIST,
} from "./run-outcome-read.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { END_STATUSES } from "./saved-status-fixture.ts";
import { STOP_CODE_LIST } from "./stop-code.ts";
import { invalidReview, reviewerHead } from "./unreadable-review-fixture.ts";

const isEndedRecord = (value: unknown): value is EndedRecord =>
  isRecord(value) && typeof value.status === "string";

function summaryOf(record: Record<string, unknown>) {
  const state: unknown = { taskId: "task-1", ...record };
  assert.ok(isEndedRecord(state));
  return describeEndedRun({ state, stateDirectory: "/state", runId: "run-1" });
}

test("an invalid-pr-text end shows its reason in error", () => {
  const summary = summaryOf({
    status: "needs-human",
    reasonKind: "invalid-pr-text",
    reason: "Review commit omitted prBody",
  });
  assert.equal(summary.error, "Review commit omitted prBody");
  assert.equal(summary.note, null);
});

test("a recorded error is printed over the reason", () => {
  const summary = summaryOf({
    status: "failed",
    error: "thrown",
    reason: "recorded",
  });
  assert.equal(summary.error, "thrown");
});

// Saved records with neither `reason` nor `error`, built from the lists of kinds.
function endsWithoutCause(): Record<string, unknown>[] {
  return END_STATUSES.flatMap((status) => {
    const kinds: Record<string, unknown>[] = {
      "needs-human": [
        // Saved before reason kinds, or before an unusable result ended `failed`.
        {},
        { reasonKind: "invalid-result" },
        ...REASON_KIND_LIST.map((reasonKind) => ({ reasonKind })),
      ],
      "checks-failed": [
        {},
        { reasonKind: "a-kind-this-code-does-not-know" },
        ...Object.keys(CHECKS_FAILED_KIND_BASIS).map((reasonKind) => ({
          reasonKind,
        })),
      ],
      failed: [
        {},
        ...STOP_CODE_LIST.map((stopCode) => ({ stopCode })),
        ...FAULT_KIND_LIST.map((reasonKind) => ({ reasonKind })),
      ],
      "human-review": [{}],
      triage: [{}],
      "readiness-complete": [{}],
    }[status];
    return kinds.map((kind) => Object.assign(kind, { status }));
  });
}

test("every non-success end has a non-null error or note", () => {
  for (const record of endsWithoutCause()) {
    if (exitCodeOf(readRunOutcome(record)) === 0) continue;
    const { error, note } = summaryOf(record);
    assert.equal(error, null, JSON.stringify(record));
    assert.ok(note, JSON.stringify(record));
  }
});

test("a failed end with a stop code is not told it recorded no cause", () => {
  const { note } = summaryOf({ status: "failed", stopCode: "timeout" });
  assert.ok(note);
  assert.doesNotMatch(note, /no cause/);
});

test("a needs-human end with an unknown reason kind is not told it names none", () => {
  const { note } = summaryOf({
    status: "needs-human",
    reasonKind: "a-kind-this-code-does-not-know",
  });
  assert.ok(note);
  assert.doesNotMatch(note, /no reason kind/);
});

test("a successful end with no recorded cause has no note", () => {
  for (const record of endsWithoutCause()) {
    if (exitCodeOf(readRunOutcome(record)) !== 0) continue;
    assert.equal(summaryOf(record).note, null, JSON.stringify(record));
  }
});

test("a resumed run that ends another way does not print the earlier end's reason", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-end-cause-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const aborted = abortedAtFailingChecks();
  const first = await runTask(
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
  // The fields an earlier end can leave on a record that is resumable at checks.
  const statePath = join(stateDirectory, `${task.id}.json`);
  await writeFile(
    statePath,
    JSON.stringify({
      ...first,
      reason: "EARLIER-REASON",
      reasonPhase: "implementation",
      stopCode: "timeout",
    }),
  );

  const resumed = await runTask(
    task,
    {
      async run(phase: string, context: PhaseContext) {
        if (context.baseline) return { result: "passed" };
        if (phase === "checks")
          return { result: "failed", findings: ["still failing"] };
        return { result: "question", questions: ["Which option?"] };
      },
    },
    stateDirectory,
    { resumeChecks: true, coordinatorIdentity },
  );

  assert.equal(resumed.status, "needs-human");
  const summary = describeEndedRun({
    state: resumed,
    stateDirectory,
    runId: "run-2",
  });
  assert.equal(summary.error, null);
  assert.ok(summary.note);
  assert.match(summary.note, /questions/);
  assert.equal(resumed.reasonPhase, undefined);
  assert.equal(resumed.stopCode, undefined);
});

test("a resumed run with a readable review drops the earlier unreadable one", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-end-cause-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const first = await runTask(
    task,
    {
      async run(phase: string, context: PhaseContext) {
        if (phase === "implementation") return implemented("3".repeat(40));
        if (phase === "checks") return { result: "passed", head: context.head };
        throw invalidReview(reviewerHead);
      },
    },
    stateDirectory,
    {
      coordinatorIdentity,
      async initializeRunRepository({
        startingCommit,
        record,
      }: {
        startingCommit: string;
        record: (metadata: Record<string, unknown>) => Promise<unknown>;
      }) {
        await record({
          repositoryPath: "/run/repository",
          currentHead: startingCommit,
          status: "initialized",
        });
      },
    },
  );
  assert.equal(first.status, "failed");

  const resumed = await runTask(
    task,
    {
      async run(phase: string, context: PhaseContext) {
        if (phase === "checks") return { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: context.head,
          findings: [],
        };
      },
    },
    stateDirectory,
    {
      resumeChecks: true,
      coordinatorIdentity,
      reopenRunRepository: () => ({ currentHead: reviewerHead }),
    },
  );

  assert.equal(resumed.status, "human-review");
  const summary = describeEndedRun({
    state: resumed,
    stateDirectory,
    runId: "run-2",
  });
  assert.equal(summary.error, null);
  assert.equal(summary.note, null);
});

test("a human-review end whose cleanup was not confirmed says why in note", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-end-cause-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  await assert.rejects(
    runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation") return implemented("3".repeat(40));
          if (phase === "checks")
            return { result: "passed", head: context.head };
          return {
            result: "reviewed",
            reviewedHead: context.head,
            findings: [],
          };
        },
        async close() {
          throw new Error("termination uncertain");
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    ),
    /termination uncertain/,
  );
  const saved: unknown = JSON.parse(
    await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
  );
  assert.ok(isRecord(saved));
  assert.equal(saved.status, "human-review");
  const summary = summaryOf(saved);
  assert.equal(summary.error, null);
  assert.ok(summary.note);
  assert.match(summary.note, /cleanupError/);
});
