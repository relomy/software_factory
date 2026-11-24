// The views `runTask` takes of its caller: the task, the phase runner and the options. Types only, so the engine stays
// under the file limit.
import type { ExecutionConfig } from "./execution-inputs.ts";
import type {
  ExecutionConfigOptions,
  RunModeOptions,
} from "./run-task-preparation.ts";
import type { ReviewedPullRequest, SeedOptions } from "./run-start.ts";
import type { makeCheckCorrection } from "./check-correction.ts";
import type { makePublish } from "./review-publication.ts";
import type { PhaseExecutionScope } from "./phase-execution-types.ts";
import type { RunFlowScope } from "./run-flow-types.ts";
import type { ResumeRequest } from "./saved-run-resume.ts";

export interface RunTaskInput {
  id: string;
  title?: string | null;
  request?: string | null;
  input: { head?: string; comments?: unknown };
}

// A method, not a property, so a runner that reads a narrower context still fits. The runner results are not checked where
// the runner returns them, and the correction group reads `result` and `findings` of them; `any` is the stand-in.
export interface PhaseRunner {
  reportsReadiness?: boolean;
  run(
    name: string,
    context: object
    // oxlint-disable-next-line typescript/no-explicit-any -- the runner result is unchecked where it is returned and the correction group reads its fields, until #371
  ): Promise<any>;
}

// What an observer receives and may flush; it never decides execution.
export interface RunObserver {
  [kind: string]: ((facts: object) => unknown) | undefined;
  flush?: () => unknown;
}

export type RunTaskOptions = RunModeOptions &
  ExecutionConfigOptions &
  SeedOptions & {
    signal?: AbortSignal;
    startFromMain?: { repositoryPath: string };
    intervention?: unknown;
    publication?: NonNullable<Parameters<typeof makePublish>[0]["publication"]>;
    discussionReader?: PhaseExecutionScope["discussionReader"];
    reviewPullRequest?: ReviewedPullRequest;
    hookGate?: Parameters<typeof makeCheckCorrection>[0]["hookGate"];
    initializeRunRepository?: RunFlowScope["initializeRunRepository"];
    reopenRunRepository?: ResumeRequest["reopenRunRepository"];
    activity?: { source?: unknown };
    coordinatorIdentity?: unknown;
    executionConfig?: ExecutionConfig;
    observer?: RunObserver;
    modelSelection?: unknown;
  };
