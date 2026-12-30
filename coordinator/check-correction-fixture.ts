// Shared fixture of the check-correction tests: the task, its heads, a scripted runner for implementation-check
// correction and a temporary state directory. Not a test file.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";

export const task = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: {
    head: "1".repeat(40),
  },
};
export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const startingCommit = task.input.head;
export const implemented = "3".repeat(40);
export const corrected = "4".repeat(40);
export const correctedAgain = "5".repeat(40);

/** A checks outcome the scripted runner returns, or a function that returns (or throws) one. */
type ChecksOutcome = Record<string, unknown>;

/** What the scripted runner is given: the checks outcome of each commit, extra run options and the implemented head. */
export interface CorrectionRun {
  checks: Record<string, ChecksOutcome | (() => ChecksOutcome)>;
  options?: RunTaskOptions;
  implementedHead?: string;
  /** A correction reports completion on the head it was given, with no commit: always, or only on the head named. */
  unchangedCorrection?: boolean | string;
  /** The task the run starts from; `task` by default. */
  from?: typeof task & { input: { images?: unknown } };
}

/** The context fields the scripted runner reads; the engine passes `head` to a checks phase. */
interface CorrectionContext {
  head: string;
  currentHead: string;
  findings: unknown;
  task?: { input: { images?: unknown } };
}

// Scripted runner for implementation-check correction. Checks outcomes are keyed by commit; the starting
// commit answers the coordinator's baseline re-run. Each correction moves to the next head.
export function correctionRun({
  checks,
  options = {},
  implementedHead = implemented,
  unchangedCorrection = false,
  from = task,
}: CorrectionRun) {
  return async (stateDirectory: string) => {
    const calls: string[] = [];
    const prompts: unknown[] = [];
    // What each phase's task carried as images, by phase name.
    const images: Record<string, unknown> = {};
    let nextHead = 4;
    const state = await runTask(
      from,
      {
        async run(phase: string, context: CorrectionContext) {
          images[phase] = context.task?.input.images;
          calls.push(
            phase === "checks" ? `checks@${context.head.slice(0, 1)}` : phase,
          );

          if (phase === "implementation")
            return {
              result: "implemented",
              head: implementedHead,
              summary: "Done.",
              blocker: "check-02 is unrelated to my change",
            };
          if (phase === "checks") {
            const outcome = checks[context.head];
            if (!outcome) throw new Error(`no checks outcome ${context.head}`);
            return typeof outcome === "function" ? outcome() : outcome;
          }
          if (phase === "correction") {
            prompts.push(context.findings);
            if (
              unchangedCorrection === true ||
              unchangedCorrection === context.currentHead
            )
              return { result: "implemented", head: context.currentHead };
            const head = String(nextHead).repeat(40);
            nextHead += 1;
            return { result: "implemented", head };
          }
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, report: { local: true }, ...options },
    );
    return { state, calls, prompts, images };
  };
}

export const failing = (...findings: string[]) => ({
  result: "failed",
  findings,
});
export const passed = { result: "passed" };

export async function inTemporaryState(
  body: (stateDirectory: string) => Promise<void>,
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-correction-"));
  try {
    await body(stateDirectory);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

export const setupFinding = (code: number) =>
  `setup exited with code ${code}: npm ci\nboom`;

type CheckAttempt = SavedRun["checkAttempts"][number];

// The saved run types its report `unknown`; these tests read its body, so a run without one fails here.
export function assertReport(
  state: SavedRun,
): asserts state is SavedRun & { report: { body: string } } {
  const { report } = state;
  assert.ok(
    typeof report === "object" &&
      report !== null &&
      "body" in report &&
      typeof report.body === "string",
    "the run has a report body",
  );
}

// A run whose first check attempt a test reads; a run without one fails here.
export function assertCheckAttempt(
  state: SavedRun,
): asserts state is SavedRun & {
  checkAttempts: [CheckAttempt, ...CheckAttempt[]];
} {
  assert.ok(state.checkAttempts.length > 0, "the run has a check attempt");
}
