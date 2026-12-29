// The views `runTask` takes of its caller: the task, the phase runner and the options. Types only, so the engine stays
// under the file limit.
import type { FixChecker, FixChecksRecord } from "./review-fix-checks.ts";
import type { StandardsReviewRecord } from "./standards-review-comment.ts";
import type { ActivityRequest } from "./activity.ts";
import type { ExecutionConfig } from "./execution-inputs.ts";
import type {
  ExecutionConfigOptions,
  RunModeOptions,
} from "./run-task-preparation.ts";
import type { ReviewedPullRequest, SeedOptions } from "./run-start.ts";
import type { makeCheckCorrection } from "./check-correction.ts";
import type { makePublish } from "./review-publication.ts";
import type { PhaseExecutionScope } from "./phase-execution-types.ts";
import type { RunFlowScope } from "./run-flow-types.ts";
import type { ResumeRequest } from "./saved-run-resume.ts";
import type { ClosableExecution } from "./execution-cleanup.ts";

export interface RunTaskInput {
  id: string;
  title?: string | null;
  request?: string | null;
  input: { head?: string; comments?: unknown };
}

// A method, not a property, so a runner that reads a narrower context still fits. What a runner returns is `unknown`:
// `checkRunnerResults` (runner-result-validation.ts) checks it where `driveRun` takes the runner, so the engine's closures
// read a typed `RunnerResult`. The engine closes the runner when the run ends (`closeExecution`), so it may have `close`.
export interface PhaseRunner extends ClosableExecution {
  reportsReadiness?: boolean;
  run(name: string, context: object): Promise<unknown>;
}

export type ExtraCorrection = (
  output: unknown,
) => ExtraCorrectionAnswer | Promise<ExtraCorrectionAnswer>;

type ExtraCorrectionAnswer =
  | {
      prompt: string;
      /** The same request without asking for a result, for a pull request review, whose findings are listed later. */
      capturePrompt?: string;
      onUnusableReply?: () => void;
    }
  | undefined;

// The context the engine passes to `run`, as a phase runner reads it: phase-execution.ts builds it for a phase, and
// check-correction.ts for a baseline checks run (`baseline`, with `head` the starting commit). The engine passes more
// (the task and its identities), and the phase's own inputs; the prompt inputs below are those prompts.ts reads.
export interface PhaseContext {
  signal?: AbortSignal;
  currentHead?: string;
  head?: string;
  baseline?: boolean;
  checkAttempt?: number;
  phaseAttempt?: number;
  modelSelection?: { provider: string; model: string };
  observation: unknown;
  readyForFirstTurn?: () => Promise<void>;
  // A method, so a runner wrapper that reads a narrower evidence still fits (`induceCheckFailure` in scripts/claude-task-acceptance/task-run.ts).
  captureEvidence?(
    evidence: unknown,
  ): Promise<{ path?: string; absolutePath?: string } | undefined>;
  recordContinuation?: (record: unknown) => Promise<void>;
  recordCorrectionTurn?: (record: unknown) => Promise<void>;
  // A pull request review (`--review-pr`, ADR 0019): the prompt, the turns and the result differ.
  prReview?: boolean;
  // Set with `prReview` when the pull request is the factory's own and its text still is, so the fix turn may correct it.
  descriptionCorrectable?: boolean;
  // The review's list of findings, handed over to be saved before the fix turn runs.
  recordReviewList?: (list: unknown) => Promise<void>;
  // What the review's first three turns left behind and the runner discarded: commits, changed or untracked files.
  recordReviewDiscard?: (discarded: {
    commits: string[];
    files: string[];
    after: "review" | "settle" | "fix" | "retake" | "checks" | "standards";
  }) => Promise<void>;
  // A pull request review's fix commits (ADR 0019): the coordinator runs the configured checks on a head while the
  // review phase is open, and the runner records what became of a failed run, including its one repair.
  checkFixes?: FixChecker;
  recordFixChecks?: (record: FixChecksRecord) => Promise<void>;
  // When the run's deadline falls, as a time in milliseconds since the epoch; absent when the run has none.
  deadlineAt?: number;
  // A checks phase run inside the review phase (the fix commits' check): a check that times out stops its own sandbox
  // only, because the review's sandbox is still in use.
  keepWorkspaceOnTimeout?: boolean;
  // The implement run's standards review session (ADR 0020): its verdict and final message, or that it did not run.
  recordStandardsReview?: (record: StandardsReviewRecord) => Promise<void>;
  // Whether the run publishes, so the phase's PR text must be usable (the correction turn applies the rules).
  requirePullRequestText?: boolean;
  extraCorrection?: ExtraCorrection;
  // A browser review's retake of its screenshots after a fix (`browser-review-runner/visual-retakes.ts`).
  visualRecheck?: VisualRecheck;
  recordSourceGitNotes: (notes: unknown) => void;
  recordSandboxHooks?: (outcome: unknown) => unknown;
  recordSandcastleIgnore?: (outcome: unknown) => unknown;
  recordWorkspace?: (workspace: WorkspaceRecord) => unknown;
  runRepository?: {
    repositoryPath: string;
    sourcePath?: string;
    sourceCommonDirectory?: string;
  };
  recordTaskWorkspace?: (path: string | undefined) => unknown;
  startingCommit?: string;
  reviewBase?: string;
  discussion?: unknown[];
  findings?: unknown[];
  pullRequest?: { title?: string; body?: string };
  draftDirectory?: string;
  evidenceDirectory?: string;
  browserValidation?: string;
  // Whether the target's setup ran in the sandbox this phase runs in, which the exploration prompt tells the model.
  setupRan?: boolean;
}

// What an observer receives and may flush; it never decides execution.
export interface RunObserver {
  [kind: string]: ((facts: object) => unknown) | undefined;
  flush?: () => unknown;
}

export type RunTaskOptions = RunModeOptions &
  ExecutionConfigOptions &
  SeedOptions & {
    signal?: AbortSignal;
    startFromMain?: { repositoryPath: string };
    intervention?: unknown;
    publication?: NonNullable<Parameters<typeof makePublish>[0]["publication"]>;
    discussionReader?: PhaseExecutionScope["discussionReader"];
    reviewPullRequest?: ReviewedPullRequest;
    hookGate?: Parameters<typeof makeCheckCorrection>[0]["hookGate"];
    initializeRunRepository?: RunFlowScope["initializeRunRepository"];
    reopenRunRepository?: ResumeRequest["reopenRunRepository"];
    inspectTaskWorkspace?: PhaseExecutionScope["options"]["inspectTaskWorkspace"];
    // When the run's deadline falls, as a time in milliseconds since the epoch; the review's repair reads it.
    deadlineAt?: number;
    activity?: ActivityRequest;
    coordinatorIdentity?: unknown;
    executionConfig?: ExecutionConfig;
    observer?: RunObserver;
    modelSelection?: unknown;
  };

/** What a run recorded of its task worktree: `fresh` when this run created it, `reused` when it found one on the branch. */
export interface WorkspaceRecord {
  kind: "fresh" | "reused";
  foundHead: string | null;
  expectedHead: string | null;
  /** `seen` when Sandcastle logged its failed-fetch warning while opening the worktree; `not-seen` is no proof the
   * fetch succeeded (a reworded warning or a worktree not reused also leaves it unseen). */
  fetchWarning: "seen" | "not-seen";
}

/** What the review turns ask of the browser review runner once a fix turn has ended and its checks have run: the runner
 * decides whether the screenshots must be retaken, and keeps the sets of screenshots. */
export interface VisualRecheck {
  /** The fix turn is about to start: the screenshots taken so far cannot be later than the head now. */
  beforeFix: () => Promise<void>;
  /** Whether the head holds a change to a UI path since the newest complete set of screenshots. After a second fix
   * (`again`), whether the head moved at all. */
  owed: (again: boolean) => Promise<boolean>;
  /** A fresh directory for one retake, and the names of the "after" screenshots it must hold. */
  open: () => Promise<{ directory: string; names: readonly string[] }>;
  /** Ends the retake: whether the directory holds every name, so that it is now the newest complete set. */
  close: () => Promise<boolean>;
  /** The fix could not be checked visually: the review comment says so. */
  unchecked: () => void;
}
