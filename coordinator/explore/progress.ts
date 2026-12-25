// The shared context of an Explore run's lifecycle: the locals that the investigation, the failure handler and the
// finalization read, and the progress holder that the investigation writes and the other two read afterwards. Types
// only, apart from `createProgress`. Private to `coordinator/explore.ts`.
import type {
  ActiveWriterIdentity,
  WriterIdentity,
} from "../writer-session.ts";
import type { ExecutionDeps } from "../execution-inputs.ts";
import type { ModelCommandsRecord } from "../model-commands.ts";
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

export interface ExploreRunState {
  taskId: string;
  runId: string;
  kind: string;
  repo: string;
  issue: number;
  startingCommit: string;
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
