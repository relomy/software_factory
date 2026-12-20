import type { ModelCommandsRecord } from "./model-commands.ts";
// The views `makePhaseExecution` takes of the run: its scope, a phase's history entry and its normalized result. Types
// only, so the factory stays under the file limit.
import type { FixChecksVerdict } from "./review-fix-checks.ts";
import type { CheckedPhaseRunner } from "./runner-result-validation.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import type {
  ChangeResult,
  ChecksResult,
  PhaseResult,
  ReviewResult,
} from "./phase-result.ts";

/** What every reader of a run's `checkAttempts` needs from one entry; the engine writes the entries. */
export interface RecordedCheckAttempt {
  result?: string;
  diagnostic?: unknown;
}

/** What a phase may be given besides its name: the head to work on, and for a correction the findings to fix. */
export interface PhaseContext {
  head?: string;
  findings?: string[];
}

/** `phase` as the callers use it: each closed phase name returns its family's union, so no caller casts. */
export interface PhaseCall {
  (
    name: "implementation" | "correction",
    context?: PhaseContext,
  ): Promise<ChangeResult>;
  (name: "review", context?: PhaseContext): Promise<ReviewResult>;
  (name: "checks", context?: PhaseContext): Promise<ChecksResult>;
}

// The saved entry of one attempt of one phase: what is known when it starts, and what each outcome adds.
export interface HistoryEntry {
  phase: string;
  status: string;
  attempt: number;
  at: string;
  modelObservations?: unknown[];
  // The shell commands the model ran, per native session; the session path stays in the saved state.
  modelCommands?: ModelCommandsRecord[];
  evidence?: unknown[];
  continuation?: { resumed?: boolean };
  correctionTurn?: unknown;
  result?: PhaseResult;
  /** The result exactly as the runner returned it, before `normalizeResult` (the run summary keeps it). */
  submittedResult?: unknown;
  completedAt?: string;
  error?: string;
  commits?: unknown;
  invalidResult?: unknown;
  modelWork?: unknown;
}

/** What the run repository's task workspace holds: the head its task ref points at and whether its worktree is dirty. */
export interface TaskWorkspaceState {
  head: string;
  dirty: boolean;
}

/** Reads the task workspace of a saved run repository, from the repository itself. */
export type TaskWorkspaceInspector = (
  repository: NonNullable<SavedRun["runRepository"]>,
) => TaskWorkspaceState | Promise<TaskWorkspaceState>;

export interface PhaseExecutionScope {
  state: SavedRun;
  statePath: string;
  stateDirectory: string;
  task: { id: string };
  options: {
    modelSelection?: unknown;
    inspectTaskWorkspace?: TaskWorkspaceInspector;
    // When the run's deadline falls, as a time in milliseconds since the epoch.
    deadlineAt?: number;
  };
  // A pull request review's checks on its fix commits (ADR 0019), run inside the review phase.
  checkFixes?: (head: string) => Promise<FixChecksVerdict>;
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
