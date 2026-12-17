// What `runTask` settles before it takes the lease: the run modes it refuses to combine, and the execution config the run
// records. Called once by `runTask` where these statements were written.
import { resolveModelSelection } from "./model-selection.ts";
import type { ExecutionConfig } from "./execution-inputs.ts";

export interface RunModeOptions {
  startFromMain?: unknown;
  retryEnded?: boolean;
  resumeChecks?: boolean;
  resumePublication?: boolean;
  publication?: unknown;
  reviewPullRequest?: { comparison?: unknown };
  /** A review replay publishes nothing, so it has no publication writers. */
  replay?: boolean;
  replayHead?: string;
}

export function assertRunModes(options: RunModeOptions) {
  const {
    startFromMain,
    retryEnded = false,
    resumeChecks = false,
    resumePublication = false,
    publication,
    reviewPullRequest,
    replay = false,
  } = options;
  if (
    retryEnded &&
    (!startFromMain || resumeChecks || resumePublication || reviewPullRequest)
  )
    throw new Error(
      "Retrying an ended run requires a fresh direct implementation start",
    );
  if (
    resumePublication &&
    (!publication || resumeChecks || startFromMain || reviewPullRequest)
  )
    throw new Error(
      "Publication recovery requires implementation publication writers and its own resume mode",
    );
  if (startFromMain && resumeChecks) {
    throw new Error(
      "Direct implementation runs start a new run and cannot be combined with resume modes",
    );
  }
  if (reviewPullRequest && (startFromMain || resumeChecks)) {
    throw new Error(
      "A PR-head run cannot be combined with direct implementation or resume modes",
    );
  }
  if (reviewPullRequest && !publication && !replay)
    throw new Error("A PR-head run requires publication writers");
  if (replay && (!reviewPullRequest || publication))
    throw new Error("A replay is a PR-head run with no publication writers");
  if (reviewPullRequest && !reviewPullRequest.comparison)
    throw new Error(
      "A PR-head run requires a review comparison (the merge-base with the pull request's target branch)",
    );
}

export interface ExecutionConfigOptions {
  executionConfig?: ExecutionConfig;
  resumeChecks?: boolean;
  resumePublication?: boolean;
}

export function resolveExecutionConfig(options: ExecutionConfigOptions) {
  const { resumeChecks = false, resumePublication = false } = options;
  const executionConfig: ExecutionConfig = {
    ...(options.executionConfig ?? {
      runner: "fixture",
      checkCommands: [],
    }),
  };
  if (
    !resumeChecks &&
    !resumePublication &&
    executionConfig.runner === "sandcastle"
  )
    executionConfig.modelSelection ??= resolveModelSelection({
      runner: "sandcastle",
      model: executionConfig.model,
    });
  return { executionConfig };
}
