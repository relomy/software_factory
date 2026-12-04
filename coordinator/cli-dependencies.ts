// The injectable dependencies of `main` and of the run path it hands them to. Types only: the defaults stay in `cli.ts`.
import type { createExploreGithub } from "./explore.ts";
import type { createGhRunner } from "./gh.ts";
import type { normalizeCreatedTracker } from "./activity.ts";
import type { ExecutionDeps } from "./execution-inputs.ts";
import type { CreateWriters } from "./review-admission.ts";
import type { observeStatusProcess } from "./status-process.ts";

// A `gh` command runner, as `createGhRunner` builds it: it resolves with the command's stdout.
export type Gh = (
  ...args: Parameters<ReturnType<typeof createGhRunner>>
) => Promise<string>;
export type FetchIssue = (repo: string, issue: number) => Promise<unknown>;

// What a label tracker factory hands back: a bare tracker, or `{ tracker, identity }`.
type MadeTracker = Parameters<typeof normalizeCreatedTracker>[0];

export interface MainDependencies {
  createWriters?: CreateWriters;
  createPhaseRunner?: ExecutionDeps["createPhaseRunner"];
  createExploreGithub?: typeof createExploreGithub;
  /** Builds the label transport for a source issue: a bare tracker, or `{ tracker, identity }`. */
  createActivityTracker?: (target: {
    repo: string;
    issue?: number;
  }) => MadeTracker | Promise<MadeTracker>;
  gh?: Gh;
  fetchIssue?: FetchIssue;
  reportProcessLifecycle?: boolean;
  observeProcess?: typeof observeStatusProcess;
  coordinatorIdentity?: unknown;
  /** The GitHub App API transport. The host entry defaults to global `fetch`. */
  fetch?: typeof fetch;
}

// What `executeRun` takes; `main` hands it everything but the run's summary callbacks.
export type RunDependencies = ExecutionDeps & {
  createWriters: CreateWriters;
  fetchIssue: FetchIssue;
};
export type MainRunDependencies = Omit<
  RunDependencies,
  "summarizeInActions" | "setRequestSummary"
>;
