// The views `makePhaseExecution` takes of the run: its scope, a phase's history entry and its normalized result. Types
// only, so the factory stays under the file limit.
import type { CheckedPhaseRunner } from "./runner-result-validation.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import type { ChangeResult } from "./task-validation.ts";

// What `phase` and the run flow read of a normalized result; the other fields pass through.
export interface PhaseResult {
  result: string;
  head?: string;
  findings?: string[];
  diagnostics?: string[];
  questions?: string[];
  summary?: string;
  details?: string;
  choices?: string[];
  blocker?: string;
  diffSummary?: string;
  prTitle?: string;
  prBody?: string;
  reviewedHead?: string;
}

/** `phase` as the run flow calls it. `normalizeResult` returns a `ChangeResult` for an implementation, so the flow
 * reads its tagged kinds (`invalid-pr-text` among them) and the compiler holds it to handling each one. */
export interface PhaseCall {
  (name: "implementation", context?: { head?: string }): Promise<ChangeResult>;
  (name: string, context?: { head?: string }): Promise<PhaseResult>;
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
  phaseRunner: CheckedPhaseRunner;
  discussionReader?: (request: {
    sourceIssue?: { repo: string; issue: number };
    pullRequest: NonNullable<SavedRun["publication"]>["pullRequest"];
  }) => Promise<unknown>;
  publication: unknown;
  signal?: AbortSignal;
  acceptOnce: () => unknown;
  observe: (kind: string, facts: object) => void;
  observationIdentity: () => object;
  phaseObservation: (phase: string, attempt: number) => unknown;
}
