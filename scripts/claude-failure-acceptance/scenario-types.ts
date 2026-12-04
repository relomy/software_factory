// The types of a failure scenario: what it is asked to run, the runner it drives, and the harness result it returns.
// Types only, so the scenario stays under the file limit.
import type { SandcastlePhaseRunner } from "../../coordinator/sandcastle-runner.ts";
import type { PhaseContext } from "../../coordinator/run-task-types.ts";
import type {
  FailureEvidence,
  ObservedWorktree,
  StreamEvent,
} from "./native-probes.ts";

export type RunnerOptions = ConstructorParameters<
  typeof SandcastlePhaseRunner
>[0];

// What a scenario's runner options add to its defaults; the runner's task is always the scenario's or Explore's.
export type ConfigOptions = Omit<Partial<RunnerOptions>, "task">;

// The runner a scenario drives: the native Sandcastle runner, or a test's fixture.
export interface ScenarioRunner {
  run(phase: string, context: SignalledContext): Promise<unknown>;
  close(options?: { discard?: boolean }): Promise<unknown>;
}

// The engine and Explore always hand a phase its abort signal. A method's parameters are compared both ways, so the
// runner fits the engine's `PhaseRunner`.
export type SignalledContext = PhaseContext & { signal: AbortSignal };

export interface AcceptanceTask {
  id: string;
  title: string;
  request: string;
  input: { head: string };
}

export interface FailureScenario {
  scenario: string;
  root: string;
  source: string;
  head: string;
  model?: string;
  token?: string;
  // A method, so a test's runner that reads the options this scenario always sets fits.
  createRunner?(
    options: RunnerOptions,
    emit: (event: StreamEvent) => void
  ): ScenarioRunner;
  nativeCreateWorktree?: (
    ...args: Parameters<NonNullable<RunnerOptions["createWorktreeImpl"]>>
  ) => Promise<ObservedWorktree>;
}

// The harness result, written to harness.json and printed.
export interface FailureResult extends Omit<FailureEvidence, "state"> {
  requestedModel: { provider: string; model: string };
  resolvedModel: string;
  accepted: boolean;
  deadlineMs: number;
  cleanupBoundMs: number;
  publication: string;
  witness: {
    level: string;
    at: string;
    tool: string;
    successfulToolCompletion: boolean;
  } | null;
  executionBoundExpired?: boolean;
  state?: {
    status: unknown;
    failedPhase: unknown;
    terminationReason: unknown;
    cleanupError: boolean;
  };
  cleanupProof?: string;
}

// The saved run or Explore record, as the verdict reads it.
export type SavedFailureState = FailureEvidence["state"];
