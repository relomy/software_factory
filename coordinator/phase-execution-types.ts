// The views `makePhaseExecution` takes of the run: its scope, a phase's history entry and its normalized result. Types
// only, so the factory stays under the file limit.
import type { SavedRun } from "./saved-run-resume.ts";

// A thrown value or a runner's turn record: the handler probes it with `?.` and no check narrows it, so it stays untyped
// (`unknown` would need a cast or a changed body). The saved run takes its types in #436.
export type Untyped = ReturnType<typeof JSON.parse>;

// What `phase` and the run flow read of a normalized result; the other fields pass through.
export interface PhaseResult {
  result: string;
  head?: string;
  findings?: string[];
  diagnostics?: string[];
  questions?: string[];
  summary?: string;
  choices?: string[];
  blocker?: string;
  diffSummary?: string;
  prTitle?: string;
  prBody?: string;
  reviewedHead?: string;
}

// The saved entry of one attempt of one phase: what is known when it starts, and what each outcome adds.
export interface HistoryEntry {
  phase: string;
  status: string;
  attempt: number;
  at: string;
  modelObservations?: unknown[];
  evidence?: unknown[];
  continuation?: { resumed?: boolean };
  result?: PhaseResult;
  completedAt?: string;
  error?: string;
  commits?: unknown;
  invalidResult?: unknown;
  modelWork?: unknown;
}

export interface PhaseExecutionScope {
  state: SavedRun;
  statePath: string;
  stateDirectory: string;
  task: { id: string };
  options: { modelSelection?: unknown };
  phaseRunner: {
    reportsReadiness?: boolean;
    run: (name: string, context: object) => Promise<unknown>;
  };
  discussionReader?: (request: { pullRequest: unknown }) => Promise<unknown>;
  publication: unknown;
  signal?: AbortSignal;
  acceptOnce: () => unknown;
  observe: (kind: string, facts: object) => void;
  observationIdentity: () => object;
  phaseObservation: (phase: string, attempt: number) => unknown;
}
