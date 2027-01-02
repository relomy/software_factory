import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { taskContentIdentity } from "./coordinator-identity.ts";
import { resumeOrStartRun } from "./saved-run-resume.ts";
import { isRecord } from "./json-record.ts";
import { record } from "./retry-fixture.ts";

const earlierCause = {
  error: "earlier error",
  reason: "earlier",
  reasonPhase: "review",
  reasonKind: "invalid-pr-text",
  stopCode: "timeout",
};

test("resumeOrStartRun archives the ended record before starting the retry run", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "saved-run-resume-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const statePath = join(stateDirectory, "sample-task.json");
  const bytes = JSON.stringify(record("failed"));
  await writeFile(statePath, bytes, { mode: 0o600 });
  const task = {
    id: "sample-task",
    input: { head: "b".repeat(40), comments: ["new"] },
  };
  const state = await resumeOrStartRun({
    task,
    statePath,
    stateDirectory,
    resumeChecks: false,
    coordinatorIdentity: {},
    executionConfig: {},
    intervention: undefined,
    reopenRunRepository: undefined,
    suppliedSource: undefined,
    resumePublication: false,
    retryEnded: true,
    diagnosticsRunId: "123e4567-e89b-12d3-a456-426614174999",
  });
  assert.equal(state.runNumber, 2);
  assert.equal(
    await readFile(
      join(
        stateDirectory,
        (state.retryOf as { archivePath: string }).archivePath,
      ),
      "utf8",
    ),
    bytes,
  );
  assert.equal(state.events.at(1)?.type, "retry");
});

test("resumeOrStartRun refuses a retry when no saved run exists", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "saved-run-resume-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  await assert.rejects(
    resumeOrStartRun({
      task: { id: "sample-task", input: { head: "b".repeat(40) } },
      statePath: join(stateDirectory, "missing.json"),
      stateDirectory,
      resumeChecks: false,
      coordinatorIdentity: {},
      executionConfig: {},
      intervention: undefined,
      reopenRunRepository: undefined,
      suppliedSource: undefined,
      resumePublication: false,
      retryEnded: true,
      diagnosticsRunId: undefined,
    }),
    /No saved ended run exists/,
  );
});

test("a publication resume clears what the earlier end recorded", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "saved-run-resume-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const statePath = join(stateDirectory, "sample-task.json");
  const head = "a".repeat(40);
  const task = { id: "sample-task", input: { head } };
  const source = { repo: "owner/repo", issue: 1 };
  await writeFile(
    statePath,
    JSON.stringify(
      record("failed", {
        inputIdentity: taskContentIdentity(task),
        correctionCycles: 0,
        reviewedHeads: [],
        checkAttempts: [],
        coordinatorIdentity: {},
        executionConfig: {},
        implementationReport: {},
        runRepository: {
          repositoryPath: "/run/repository",
          status: "initialized",
          currentHead: head,
        },
        events: [{ type: "publication-started", commit: head }],
        ...earlierCause,
        unreadableReview: { error: "unreadable", comment: null },
      }),
    ),
    { mode: 0o600 },
  );
  const state = await resumeOrStartRun({
    task,
    statePath,
    stateDirectory,
    resumeChecks: false,
    coordinatorIdentity: {},
    executionConfig: {},
    intervention: undefined,
    reopenRunRepository: () => ({ currentHead: head }),
    suppliedSource: source,
    resumePublication: true,
    retryEnded: false,
    diagnosticsRunId: undefined,
  });
  assert.equal(state.status, "running");
  for (const field of Object.keys(earlierCause))
    assert.equal(Object.hasOwn(state, field), false, field);
  const prior = state.events.at(-1)?.priorOutcome;
  assert.ok(isRecord(prior));
  for (const [field, value] of Object.entries(earlierCause))
    assert.equal(prior[field], value, field);
  // A report-only recovery reports the saved review, so publication resume keeps it.
  assert.equal(Object.hasOwn(state, "unreadableReview"), true);
});

test("a checks resume keeps the earlier end's cause in its event", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "saved-run-resume-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const statePath = join(stateDirectory, "sample-task.json");
  const head = "a".repeat(40);
  const task = { id: "sample-task", input: { head } };
  await writeFile(
    statePath,
    JSON.stringify(
      record("checks-failed", {
        inputIdentity: taskContentIdentity(task),
        currentHead: head,
        correctionCycles: 0,
        reviewedHeads: [],
        checkAttempts: [],
        coordinatorIdentity: {},
        executionConfig: {},
        runRepository: undefined,
        history: [
          {
            phase: "checks",
            status: "completed",
            result: { result: "failed" },
          },
        ],
        ...earlierCause,
      }),
    ),
    { mode: 0o600 },
  );
  const state = await resumeOrStartRun({
    task,
    statePath,
    stateDirectory,
    resumeChecks: true,
    coordinatorIdentity: {},
    executionConfig: {},
    intervention: undefined,
    reopenRunRepository: undefined,
    suppliedSource: undefined,
    resumePublication: false,
    retryEnded: false,
    diagnosticsRunId: undefined,
  });
  for (const field of Object.keys(earlierCause))
    assert.equal(Object.hasOwn(state, field), false, field);
  const prior = state.events.at(-1)?.priorOutcome;
  assert.ok(isRecord(prior));
  for (const [field, value] of Object.entries(earlierCause))
    assert.equal(prior[field], value, field);
});
