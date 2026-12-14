// The types the browser review runner shares with its callers: aliases of `SandcastlePhaseRunner`'s own types, which
// cannot drift from the class it extends, and the narrow interface `sandcastleRunner` returns.
import type { PhaseRunner } from "./run-task-types.ts";
import type { SandcastlePhaseRunner } from "./sandcastle-runner.ts";

export type RunnerArguments = ConstructorParameters<
  typeof SandcastlePhaseRunner
>[0];
export type Sandbox = NonNullable<SandcastlePhaseRunner["sandbox"]>;
// The class itself, for a test that reads the runner's own members.
export type BaseRunner = SandcastlePhaseRunner;

// What the browser review adds to the phase context the class declares: the engine passes more than the class reads.
export type PhaseContext = Parameters<
  SandcastlePhaseRunner["runAgentPhase"]
>[1] & {
  browserValidation?: string;
  noBrowserNotice?: string;
  captureEvidence?: (evidence: {
    browserValidation: Record<string, unknown>;
  }) => Promise<unknown>;
};

export interface SandcastleRunner extends PhaseRunner {
  close(options?: { discard?: boolean }): Promise<void>;
}
