// The injectable dependencies of `main` and of the run path it hands them to. Types only: the defaults stay in `cli.ts`.
import type { WriteRunRecord } from "./actions-summary.ts";
import type { createExploreGithub } from "./explore.ts";
import type { createGhRunner } from "./gh.ts";
import type { ActivityTarget, normalizeCreatedTracker } from "./activity.ts";
import type { ExecutionDeps } from "./execution-inputs.ts";
import type { FetchOpenBlockers } from "./issue-blockers.ts";
import type {
  CreatePullRequestReader,
  CreateWriters,
} from "./review-admission.ts";
import type { RunTiming } from "./run-timing.ts";
import type { observeStatusProcess } from "./status-process.ts";
import type { ActiveWriterSession } from "./writer-session.ts";
import type { Wait } from "./retry-delays.ts";

// A `gh` command runner, as `createGhRunner` builds it: it resolves with the command's stdout.
export type Gh = (
  ...args: Parameters<ReturnType<typeof createGhRunner>>
) => Promise<string>;
/** What `main` hands a GitHub factory: the factory's own options and the run's writer session, the same for all of them. */
export type WithSession<Options> = Options & { session: ActiveWriterSession };
/** `inputsDirectory` is the run's inputs folder, named by a read whose images the run's agents are to open. */
export type FetchIssue = (
  repo: string,
  issue: number,
  options?: { inputsDirectory?: string },
) => Promise<unknown>;

// What a label tracker factory hands back: a bare tracker, or `{ tracker, identity }`.
type MadeTracker = Parameters<typeof normalizeCreatedTracker>[0];

export interface MainDependencies {
  createWriters?: (
    options: WithSession<Parameters<CreateWriters>[0]>,
  ) => ReturnType<CreateWriters>;
  createPhaseRunner?: ExecutionDeps["createPhaseRunner"];
  createExploreGithub?: typeof createExploreGithub;
  /** Builds the label transport for a source issue: a bare tracker, or `{ tracker, identity }`. */
  createActivityTracker?: (
    request: WithSession<{ target: ActivityTarget }>,
  ) => MadeTracker | Promise<MadeTracker>;
  /** A test hook: the read-only pull request source of `review --replay`. */
  createPullRequestReader?: CreatePullRequestReader;
  gh?: Gh;
  fetchIssue?: FetchIssue;
  /** A test hook like `fetchIssue`: production reads the blockers through the session's runner. */
  fetchOpenBlockers?: FetchOpenBlockers;
  reportProcessLifecycle?: boolean;
  observeProcess?: typeof observeStatusProcess;
  coordinatorIdentity?: unknown;
  /** The GitHub App API transport. The host entry defaults to global `fetch`. */
  fetch?: typeof fetch;
  /** The App session's pause before it retries a GitHub 5xx; a real timer when absent. */
  wait?: Wait;
  /** The environment `main` reads `LABEL_EVENT_ID` (the label event the forwarder named) from, and `review --replay`
   * reads `FACTORY_APP_SLUG` from; defaults to the process environment. */
  env?: Record<string, string | undefined>;
  /** Where an ended run's record goes as the job output; the host entry wraps the default to learn whether it wrote. */
  writeRunRecord?: WriteRunRecord;
  /** The run's start, from the process entry point; defaults to now. `main` sets `requestedAt` on it, so the entry's
   * fallback record has the time too. */
  timing?: RunTiming;
}

// What `executeRun` takes; `main` hands it everything but the run's summary callbacks.
export type RunDependencies = ExecutionDeps & {
  createWriters: CreateWriters;
  fetchIssue: FetchIssue;
  fetchOpenBlockers: FetchOpenBlockers;
};
export type MainRunDependencies = Omit<
  RunDependencies,
  "summarizeInActions" | "setRequestSummary"
>;
