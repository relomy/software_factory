// The shared context of an Explore run's lifecycle: the locals that the investigation, the failure handler and the
// finalization read, and the progress holder that the investigation writes and the other two read afterwards, with the
// exploration phase's facts: its start, end and sessions, and the run's own end. Private to `coordinator/explore.ts`.
import { upsertSession } from "../model-commands.ts";
import type {
  ActiveWriterIdentity,
  WriterIdentity,
} from "../writer-session.ts";
import type { ExecutionDeps } from "../execution-inputs.ts";
import type { ModelCommandsRecord } from "../model-commands.ts";
import type { TokenUsage } from "../model-usage.ts";
import type { RunTiming } from "../run-timing.ts";
import type { PhaseFacts } from "../run-summary.ts";
import type { RestEntry } from "../trusted-text.ts";
import type { createExplorePersistence } from "./persistence.ts";
import type { ListedIssue, NewIssue } from "../gh.ts";
import type { CandidateIssue } from "./candidate-filing.ts";

export interface ExploreRunRepository {
  status?: string;
  repositoryPath: string;
  taskRef: string;
  currentHead?: string;
  taskWorkspace?: string;
}

export interface ExploreRunOptions {
  issue: number;
  repositoryPath: string;
  runner: string;
  codexHome?: string;
  claudeTokenFile?: string;
  branch?: string;
  runRepository?: ExploreRunRepository;
  modelSelection?: { provider: string; model: string } | null;
}

type ExplorePersistence = ReturnType<typeof createExplorePersistence>;
export type ExploreOutput = Parameters<
  ExplorePersistence["retainExperiments"]
>[0];

export interface ExplorePublication {
  status: string;
  attempts?: number;
  comment?: { id?: unknown };
  error?: string;
}

export interface ExploreEvidence {
  resolvedModel?: unknown;
  modelCommands?: ModelCommandsRecord;
}

/** The exploration phase as the saved record keeps it, for the run record's seconds and tokens. The run prints its
 * saved record, so a session is its usage only: no command and no path. */
export interface SavedExploration {
  startedAt?: string;
  endedAt?: string;
  /** One entry for each session read; `usage` is null for one that gave none. */
  sessions: { usage: TokenUsage | null }[];
}

export interface ExploreRunState {
  taskId: string;
  runId: string;
  kind: string;
  repo: string;
  issue: number;
  startingCommit: string;
  /** `endedAt` is absent until the investigation ends (`endTiming`). */
  timing: RunTiming & { endedAt?: string };
  runRepository?: ExploreRunRepository;
  executionConfig: {
    repositoryPath?: string;
    runRepository?: unknown;
    claudeTokenFile?: string;
  };
  writerIdentity?: WriterIdentity | null;
  linkedContext: unknown;
  explorePromptNote?: string;
  /** Set when the run was given the architecture-review prompt. */
  architectureReview?: boolean;
  /** The candidates being filed and their issue numbers, once the report is published. */
  candidateIssues?: CandidateIssue[];
  /** Why candidates are still unfiled and what to do next; absent once every one is filed. */
  candidateFilingError?: string;
  /** Whether the host closed the review issue; absent for an ordinary Explore. */
  reviewIssueClosed?: boolean;
  /** Why the review issue is still open though every candidate is filed, and what to do next. */
  reviewCloseError?: string;
  modelObservations?: unknown[];
  evidence?: string[];
  continuations?: unknown[];
  sourceGitNotes?: unknown[];
  investigationOutcome: string | null;
  /** The verdict of the saved report; absent for an architecture review and for a run that ended without one. */
  verdict?: string;
  terminationReason: string | null;
  history: unknown[];
  /** Absent until the exploration starts. */
  exploration?: SavedExploration;
  report?: string;
  publication: ExplorePublication;
  error?: string;
  /** Why a thrown error ended the run (`stop-code.ts`). */
  stopCode?: string;
  cleanupError?: string;
  repositoryError?: string;
  draftError?: string;
  latestDraft?: string;
  finalEndedAt?: string;
}

export interface ExploreIssue extends RestEntry {
  title?: unknown;
  body?: unknown;
  comments: number;
  number?: unknown;
  pull_request?: unknown;
  state?: unknown;
}

export interface ExploreComment extends RestEntry {
  body?: string;
  id?: unknown;
}

export interface ExploreGithub {
  identity?: ActiveWriterIdentity | null;
  getIssue: (issue: number) => Promise<ExploreIssue>;
  listComments: (issue: number) => Promise<ExploreComment[]>;
  lockConversation: (request: {
    number: number;
  }) => Promise<"locked" | "already-locked">;
  createComment: (
    issue: number,
    body: string,
  ) => Promise<{ id?: unknown } | undefined>;
  createIssue: (issue: NewIssue) => Promise<{ number?: unknown } | undefined>;
  listIssuesCreatedBy: (login: string) => Promise<ListedIssue[]>;
  closeIssue: (issue: number) => Promise<{ state?: unknown } | undefined>;
}

export interface ExploreRunner {
  reportsReadiness?: boolean;
  run: (
    phase: string,
    request: Record<string, unknown>,
  ) => Promise<ExploreOutput & { result: string }>;
}

export interface ExploreProgress {
  runner: ExploreRunner | undefined;
  github: ExploreGithub | undefined;
  stage: string;
  /** The exploration phase as the coordinator saw it: its boundaries and the sessions its turns left (run summary). */
  exploration: {
    startedAt?: string;
    endedAt?: string;
    /** The result exactly as the runner returned it, before the report checks change it. */
    submittedResult?: unknown;
    sessions: ModelCommandsRecord[];
  };
}

export function createProgress(): ExploreProgress {
  return {
    runner: undefined,
    github: undefined,
    stage: "context-loading",
    exploration: { sessions: [] },
  };
}

export interface ExploreRun extends ExplorePersistence {
  state: ExploreRunState;
  options: ExploreRunOptions;
  progress: ExploreProgress;
  directory: string;
  id: string;
  head: string;
  repo: string;
  statePath: string;
  lease: { cleanupError?: string };
  signal: AbortSignal;
  bounded: <T>(operation: () => T | Promise<T>) => Promise<T>;
  createGithub: (request: {
    repo: string;
    activityIssue?: number;
    signal?: AbortSignal;
  }) => Promise<ExploreGithub>;
  createPhaseRunner: (
    options: ExploreRunOptions,
    task: Parameters<ExecutionDeps["createPhaseRunner"]>[1],
    ...rest: unknown[]
  ) => Promise<ExploreRunner>;
  saveRecord: (path: string, contents: string) => Promise<void>;
  activity: {
    accept: (state: ExploreRunState) => Promise<unknown>;
    finalize: () => Promise<unknown>;
  };
  deadline: ReturnType<typeof setTimeout>;
  onInterrupt: () => void;
}

/** Saves the run's end once, before its first report is rendered, so every report of the run and its job output give the
 * same run time. */
export function endTiming({ timing }: Pick<ExploreRunState, "timing">) {
  timing.endedAt ??= new Date().toISOString();
}

type ExplorationRun = Pick<ExploreRun, "state" | "progress">;

function keepExploration({ state, progress }: ExplorationRun) {
  const { startedAt, endedAt, sessions } = progress.exploration;
  state.exploration = {
    startedAt,
    endedAt,
    sessions: sessions.map(({ usage }) => ({ usage: usage ?? null })),
  };
}

export function startExploration(run: ExplorationRun) {
  run.progress.exploration.startedAt = new Date().toISOString();
  keepExploration(run);
}

/** Keeps a session a turn left. An aborted turn may hand one over after the phase ended and its report was posted: only
 * the run summary takes it then, so the comment and the CLI summary carry the same record. */
export function addExplorationSession(
  run: ExplorationRun,
  session: ModelCommandsRecord,
) {
  const { exploration } = run.progress;
  exploration.sessions = upsertSession(exploration.sessions, session);
  if (!exploration.endedAt) keepExploration(run);
}

/** Ends the phase, however it ended: a deadline during setup included, and before any report is rendered. */
export function endExploration(run: ExplorationRun) {
  run.progress.exploration.endedAt = new Date().toISOString();
  keepExploration(run);
}

/** The exploration phase as the run summary records it: one attempt from the start of execution, none before it. It is
 * incomplete unless a result was submitted and the phase ended. */
export function explorePhaseFacts({
  exploration,
}: ExploreProgress): PhaseFacts[] {
  if (exploration.startedAt === undefined) return [];
  return [
    {
      kind: "explore",
      attempt: 1,
      startedAt: exploration.startedAt,
      endedAt: exploration.endedAt,
      result: exploration.submittedResult,
      modelCommands: exploration.sessions,
    },
  ];
}
