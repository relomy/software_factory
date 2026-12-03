// The review runner's own view of `SandcastlePhaseRunner`, which it extends: only the members it calls, overrides or
// reads, with the narrower types its overrides use. The review runner relies on one behaviour of the base: `runAgentPhase` probes the
// agent's environment and runs the agent in `this.sandbox`, and makes its own git reads through `exec`.
import type { GrantableOptions } from "./browser-grant.ts";
import type { PhaseRunner } from "./run-task-types.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";

export type RunnerArguments = ConstructorParameters<
  typeof SandcastlePhaseRunner
>[0];

export interface Sandbox {
  exec(
    command: string
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface PhaseContext {
  currentHead?: string;
  phaseAttempt?: number;
  signal?: AbortSignal;
  browserValidation?: string;
  captureEvidence?: (evidence: {
    browserValidation: Record<string, unknown>;
  }) => Promise<unknown>;
  recordSourceGitNotes?: (lines: string[]) => unknown;
}

interface SourceGitGuard {
  around<Result>(
    work: () => Promise<Result>,
    options: { onInformational?: (lines: string[]) => unknown }
  ): Promise<Result>;
}

interface TaskSandboxes {
  withReviewSandbox<Result>(
    grant: <Options extends GrantableOptions>(options: Options) => Options,
    use: (sandbox: Sandbox) => Promise<Result>,
    options: { reviewSignal?: AbortSignal }
  ): Promise<Result>;
}

export interface SandcastleRunner extends PhaseRunner {
  close(options?: { discard?: boolean }): Promise<void>;
}

// Without `gitToolPath`, `runtimeDirectory` and `task`, which `BaseRunner` adds with the review runner's narrower types
// (the class declares them with wider ones); replacing this view by the class itself needs the review runner's
// `sandbox`, `task` and context types reworked.
interface ClassRunner extends SandcastleRunner {
  sandbox: Sandbox | undefined;
  taskSandboxes: TaskSandboxes;
  exec(command: string, sandbox?: Sandbox): Promise<unknown>;
  runAgentPhase(phase: string, context: PhaseContext): Promise<unknown>;
  sourceGitGuard(): Promise<SourceGitGuard>;
  writeDiagnostic(name: string, contents: string): Promise<void>;
}

export interface BaseRunner extends ClassRunner {
  gitToolPath: string;
  runtimeDirectory: string;
  task: { id: string };
}

export const BaseSandcastleRunner = SandcastlePhaseRunner as new (
  runnerArguments: RunnerArguments
) => ClassRunner;
