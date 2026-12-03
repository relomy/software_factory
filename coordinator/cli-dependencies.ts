// The injectable dependencies of `main` and of the run path it hands them to. Types only: the defaults stay in `cli.ts`.
import type { createExploreGithub } from "./explore.ts";
import type { createActivityTracker, createGhRunner } from "./gh.mjs";
import type { ExecutionDeps } from "./execution-inputs.ts";
import type { CreateWriters } from "./review-admission.ts";
import type { observeStatusProcess } from "./status-process.ts";

// `createGhRunner` is untyped (its promise is `Promise<any>`); what it resolves with is the command's stdout.
export type Gh = (
  ...args: Parameters<ReturnType<typeof createGhRunner>>
) => Promise<string>;
export type FetchIssue = (repo: string, issue: number) => Promise<unknown>;

export interface MainDependencies {
  createWriters?: CreateWriters;
  createPhaseRunner?: ExecutionDeps["createPhaseRunner"];
  createExploreGithub?: typeof createExploreGithub;
  createActivityTracker?: typeof createActivityTracker;
  gh?: Gh;
  fetchIssue?: FetchIssue;
  reportProcessLifecycle?: boolean;
  observeProcess?: typeof observeStatusProcess;
  coordinatorIdentity?: unknown;
  /** The GitHub App API transport of the App writer source; only the production entry passes the global `fetch`. */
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
