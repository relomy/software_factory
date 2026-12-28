// The acceptance task run: the production engine over a native runner whose first passing head check is faulted,
// with the turn evidence it captures, and the checks the run must pass.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runTask } from "../../coordinator/engine.ts";
import { hostGit } from "../../coordinator/host-git.ts";
import { initializeRunRepository } from "../../coordinator/run-repository.ts";
import { checkCommitHooks } from "../../coordinator/hook-gate.ts";
import type {
  RunTaskInput,
  PhaseContext,
} from "../../coordinator/run-task-types.ts";
import type { ExecutionConfig } from "../../coordinator/execution-inputs.ts";
import { fields } from "../../coordinator/shape-parsers.ts";

// The turn evidence the native runner captures, as the acceptance reads it.
export interface TurnEvidence {
  promptEvidence?: { form?: string; sessionId?: string; sessionPath?: string };
  resolvedModel?: { status?: string; model?: string };
  modelSelection?: unknown;
}

// A phase result as the acceptance reads it. The runner's result type is `unknown`; the wrapper checks it is an
// object, and the engine checks the rest.
export interface PhaseOutcome {
  result?: unknown;
}

// The context the engine hands a phase; it always supplies `captureEvidence`. A method, so the native runner fits.
type AcceptanceContext = Omit<PhaseContext, "captureEvidence"> & {
  captureEvidence(
    item: TurnEvidence,
  ): ReturnType<NonNullable<PhaseContext["captureEvidence"]>>;
};

// The native runner as `induceCheckFailure` wraps it.
export interface NativeRunner {
  run(phase: string, context: AcceptanceContext): Promise<unknown>;
  close(options?: { discard?: boolean }): Promise<unknown>;
}

export interface PhaseCall {
  phase: string;
  head: string | undefined;
  actual: PhaseOutcome;
}

export type CapturedEvidence = TurnEvidence & {
  phase: string;
  session: string | null;
};

export interface AcceptanceTask extends RunTaskInput {
  input: { head: string };
}

// Only the first successful head check is faulted. Baseline and later checks are native.
export function induceCheckFailure(runner: NativeRunner) {
  let induced = false;
  const calls: PhaseCall[] = [];
  const evidence: CapturedEvidence[] = [];
  return {
    calls,
    evidence,
    async run(phase: string, context: AcceptanceContext) {
      const actual: PhaseOutcome = fields(
        await runner.run(phase, {
          ...context,
          captureEvidence: async (item) => {
            const session = item.promptEvidence?.sessionPath
              ? await readFile(item.promptEvidence.sessionPath, "utf8")
              : null;
            evidence.push({ phase, ...item, session });
            return context.captureEvidence(item);
          },
        }),
        "phase result",
      );
      calls.push({ phase, head: context.head ?? context.currentHead, actual });
      if (phase === "checks" && !induced && actual.result === "passed") {
        induced = true;
        return {
          result: "failed",
          findings: [
            "check-01 exited with code 1: acceptance fixture requires adding correction.txt containing corrected",
          ],
        };
      }
      return actual;
    },
    close: (...args: [options?: { discard?: boolean }]) =>
      runner.close(...args),
  };
}

// The part of a saved run that `verifyTask` reads.
interface VerifiedRun {
  status: string;
  correctionCycles: number;
  checkAttempts: { attribution?: { attribution?: string }[] }[];
}

export function verifyTask(
  state: VerifiedRun,
  calls: Pick<PhaseCall, "phase" | "actual">[],
) {
  assert.equal(state.status, "human-review");
  assert.equal(state.correctionCycles, 1);
  assert.deepEqual(
    calls.map((x) => x.phase),
    ["implementation", "checks", "checks", "correction", "checks", "review"],
  );
  assert.equal(calls[1]?.actual.result, "passed");
  assert.equal(calls[2]?.actual.result, "passed");
  assert.equal(calls[4]?.actual.result, "passed");
  assert.equal(
    state.checkAttempts[0]?.attribution?.[0]?.attribution,
    "introduced",
  );
}

// The name and message `validation-error.json` records: read from any thrown object, `Error` or not; a thrown value
// that is not an object has neither.
export function errorFields(error: unknown): {
  name?: unknown;
  message?: unknown;
} {
  if (typeof error !== "object" || error === null) return {};
  return {
    name: "name" in error ? error.name : undefined,
    message: "message" in error ? error.message : undefined,
  };
}

export function describeCleanup(
  outcome: ({ cleanupError?: unknown } & object) | undefined,
) {
  if (!outcome) return "engine close outcome unobserved";
  return outcome.cleanupError
    ? "engine recorded cleanup failure"
    : "engine close returned under ADR 0008 best effort; descendants unconfirmed";
}

export function taskConfiguration({
  task,
  source,
  root,
  token,
}: {
  task: AcceptanceTask;
  source: string;
  root: string;
  token: string;
}) {
  const selection = { provider: "claude", model: "claude-haiku-5-5" };
  const checks = ["git diff --check"];
  const setup: string[] = [];
  return {
    runner: {
      task,
      repositoryPath: source,
      branch: `factory/${task.id}`,
      model: selection.model,
      modelSelection: selection,
      claudeTokenFile: resolve(token),
      checks,
      setup,
      runtimeDirectory: join(root, "runtime"),
      cacheDirectory: join(root, "cache"),
      diagnosticsDirectory: join(root, "diagnostics"),
    },
    execution: {
      runner: "sandcastle",
      model: selection.model,
      modelSelection: selection,
      branch: `factory/${task.id}`,
      checkCommands: checks,
      setupCommands: setup,
      factoryConfigCommit: null,
    },
  };
}

export function executeTask({
  task,
  runner,
  root,
  source,
  execution,
  signal,
}: {
  task: RunTaskInput;
  runner: ReturnType<typeof induceCheckFailure>;
  root: string;
  source: string;
  execution: ExecutionConfig;
  signal?: AbortSignal;
}) {
  return runTask(task, runner, join(root, "state"), {
    signal,
    report: { local: true },
    executionConfig: execution,
    initializeRunRepository: ({ startingCommit, taskId, record }) =>
      initializeRunRepository({
        sourcePath: source,
        startingCommit,
        taskId,
        runId: "acceptance",
        taskRef: `refs/heads/factory/${taskId}`,
        directory: join(root, "run-repository"),
        git: hostGit,
        record,
      }),
    hookGate: (range) => checkCommitHooks({ repositoryPath: source, ...range }),
  });
}
