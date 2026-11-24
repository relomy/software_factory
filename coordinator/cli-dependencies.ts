// The injectable dependencies of `main` and of the run path it hands them to. Types only: the defaults stay in `cli.ts`.
import type { createExploreGithub } from "./explore.mjs";
import type {
  createActivityTracker,
  createGhRunner,
  createImplementationWriters,
} from "./gh.mjs";
import type { ExecutionDeps } from "./execution-inputs.ts";
import type { observeStatusProcess } from "./status-process.ts";

export type Gh = ReturnType<typeof createGhRunner>;
export type FetchIssue = (repo: string, issue: number) => Promise<unknown>;

export interface MainDependencies {
  createWriters?: typeof createImplementationWriters;
  createPhaseRunner?: ExecutionDeps["createPhaseRunner"];
  createExploreGithub?: typeof createExploreGithub;
  createActivityTracker?: typeof createActivityTracker;
  gh?: Gh;
  fetchIssue?: FetchIssue;
  reportProcessLifecycle?: boolean;
  observeProcess?: typeof observeStatusProcess;
  coordinatorIdentity?: unknown;
}

// What `executeRun` takes; `main` hands it everything but the run's summary callbacks.
export type RunDependencies = ExecutionDeps & {
  createWriters: typeof createImplementationWriters;
  fetchIssue: FetchIssue;
};
export type MainRunDependencies = Omit<
  RunDependencies,
  "summarizeInActions" | "setRequestSummary"
>;
