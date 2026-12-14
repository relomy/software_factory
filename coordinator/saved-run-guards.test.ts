// What the run code refuses when the saved run lacks a record it reads right after the step that makes it: the check
// attempt of attributed failures, the invalid-result history entry, the resume event and the publication of a report-only
// recovery, the run repository a task workspace belongs to, and the metadata of a run repository. Each is a thrown refusal, as an absent record was a
// thrown `TypeError` before.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeCheckCorrection } from "./check-correction.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import { makeInvalidResultEnding } from "./invalid-result-ending.ts";
import { makePhaseExecution } from "./phase-execution.ts";
import { runFlow } from "./run-flow.ts";
import type {
  ChangeResult,
  ChecksResult,
  PhaseResult,
  ReviewResult,
} from "./phase-result.ts";

const head = "3".repeat(40);
const starting = "1".repeat(40);
const task = { id: "pilot-task", input: { head: starting } };

const runState = (overrides: Record<string, unknown> = {}) => ({
  taskId: task.id,
  status: "running",
  currentPhase: "checks",
  currentHead: head,
  startingCommit: starting,
  correctionCycles: 0,
  history: [],
  checkAttempts: [],
  events: [],
  reviewedHeads: [],
  ...overrides,
});

type RunState = Record<string, unknown> & ReturnType<typeof runState>;

async function inTemporaryState(
  body: (stateDirectory: string, statePath: string) => Promise<void>,
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-guards-"));
  try {
    await body(stateDirectory, join(stateDirectory, `${task.id}.json`));
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("attributed failures with no recorded check attempt are refused, not written onto nothing", async () => {
  await inTemporaryState(async (_directory, statePath) => {
    const state: RunState = runState();
    const { attributedChecks } = makeCheckCorrection({
      phaseRunner: { run: async () => ({ result: "passed" }) },
      task,
      state,
      statePath,
      publication: undefined,
      // The head's checks fail but record no attempt: the phase that records one never ran.
      phase: failedChecks,
      phaseObservation: () => undefined,
      recordSourceGitNotes: async () => {},
    });
    await assert.rejects(
      attributedChecks(head),
      /Checks failed at \w+ but the saved run records no check attempt; inspect the saved run/,
    );
  });
});

test("a checks error with no invalid-result history entry is refused, not recorded on nothing", async () => {
  await inTemporaryState(async (_directory, statePath) => {
    const state: RunState = runState();
    const { endOnInvalidResult } = makeInvalidResultEnding({
      state,
      statePath,
      attributedChecks: async () => {
        throw new Error("checks could not run");
      },
      publication: undefined,
      task,
    });
    const error = new InvalidResultError({
      phase: "implementation",
      turns: [{ kind: "invalid", error: "bad block", blocks: ["x"] }],
      head,
      commits: [],
      message: "invalid result",
    });
    await assert.rejects(
      endOnInvalidResult(error),
      /The saved run's history holds no invalid-result entry for the checks error; inspect the saved run/,
    );
    assert.equal(state.status, "running");
  });
});

test("a task workspace is refused when the run has no run repository", async () => {
  await inTemporaryState(async (stateDirectory, statePath) => {
    const state: RunState = runState({
      runRepository: {
        repositoryPath: "/run/repository",
        status: "initialized",
        currentHead: head,
      },
    });
    const { phase } = makePhaseExecution({
      state,
      statePath,
      stateDirectory,
      task,
      options: {},
      phaseRunner: {
        run: async (
          _name: string,
          context: { recordTaskWorkspace?: (path: string) => Promise<void> },
        ) => {
          // The run repository is gone by the time the sandbox reports its workspace.
          delete state.runRepository;
          await context.recordTaskWorkspace?.("/run/workspace");
          return { result: "passed" };
        },
      },
      publication: undefined,
      acceptOnce: () => undefined,
      observe: () => {},
      observationIdentity: () => ({}),
      phaseObservation: () => undefined,
    });
    await assert.rejects(
      phase("checks"),
      /Cannot record the task workspace \/run\/workspace: the saved run has no run repository; inspect the saved run/,
    );
  });
});

test("run repository metadata the run could not be reopened from is refused when it is recorded", async () => {
  await inTemporaryState(async (stateDirectory, statePath) => {
    const state: RunState = runState();
    const { recordRunRepository } = makePhaseExecution({
      state,
      statePath,
      stateDirectory,
      task,
      options: {},
      phaseRunner: { run: async () => ({ result: "passed" }) },
      publication: undefined,
      acceptOnce: () => undefined,
      observe: () => {},
      observationIdentity: () => ({}),
      phaseObservation: () => undefined,
    });
    await assert.rejects(
      recordRunRepository({ status: "initializing" }),
      /Run repository metadata is not valid: runRepository.repositoryPath must be a string; storage retained/,
    );
    assert.equal(state.runRepository, undefined);
    await recordRunRepository({
      repositoryPath: "/run/repository",
      status: "initializing",
      currentHead: head,
      owner: "kept",
    });
    assert.deepEqual(state.runRepository, {
      repositoryPath: "/run/repository",
      status: "initializing",
      currentHead: head,
      owner: "kept",
    });
  });
});

// The head's checks fail with one finding; no other phase runs.
function failedChecks(
  name: "implementation" | "correction",
): Promise<ChangeResult>;
function failedChecks(name: "review"): Promise<ReviewResult>;
function failedChecks(name: "checks"): Promise<ChecksResult>;
async function failedChecks(name: string): Promise<PhaseResult> {
  assert.equal(name, "checks");
  return { result: "failed", findings: ["check-01 failed"] };
}

// A recovery runs only the checks phase, and they pass.
function checksOnly(
  name: "implementation" | "correction",
): Promise<ChangeResult>;
function checksOnly(name: "review"): Promise<ReviewResult>;
function checksOnly(name: "checks"): Promise<ChecksResult>;
async function checksOnly(name: string): Promise<PhaseResult> {
  assert.equal(name, "checks");
  return { result: "passed" };
}

// The scope of a publication recovery that reaches the report-only branch; each test leaves out one record.
function recovery(state: RunState, statePath: string) {
  return {
    state,
    statePath,
    stateDirectory: join(statePath, ".."),
    task,
    resumeChecks: false,
    resumePublication: true as const,
    publication: { base: "main" },
    recordRunRepository: async () => {},
    phase: checksOnly,
    acceptOnce: () => undefined,
    attributedChecks: async () => ({ result: "passed", failures: [] }),
    correct: async () => undefined,
    correctIfNeeded: async () => undefined,
    rangeRejected: async () => null,
    finalReview: async () => state,
    endOnInvalidResult: async () => state,
    publish: async () => {},
  };
}

test("a publication recovery with no resume event is refused", async () => {
  await inTemporaryState(async (_directory, statePath) => {
    await assert.rejects(
      runFlow(recovery(runState(), statePath)),
      /The saved run records no publication resume; inspect the saved run/,
    );
  });
});

test("a report-only recovery with no saved publication is refused", async () => {
  await inTemporaryState(async (_directory, statePath) => {
    const state = runState({
      events: [
        { type: "publication-started", branch: "factory/pilot", base: "main" },
        { type: "resume", operation: "publication", reportOnly: true },
      ],
    });
    await assert.rejects(
      runFlow(recovery(state, statePath)),
      /The saved run records no publication to report on; inspect the saved run/,
    );
  });
});
