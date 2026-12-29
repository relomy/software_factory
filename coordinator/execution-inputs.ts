// The execution inputs of a run: the commands, model selection and saved facts it uses. Hides whether they come from the saved record or from the fresh .factory.json.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReportTarget } from "./report.ts";
import type {
  PublicationSummaryState,
  WriteRunRecord,
} from "./actions-summary.ts";
import type { CliOptions, ModelSelection, RunOptions } from "./cli-options.ts";
import type { SavedDiffBaseInputs } from "./diff-base.ts";
import { gitFileReader, loadFactoryConfig } from "./factory-config.ts";
import type { HandoffConfig } from "./handoff-tier.ts";
import type { ConversationLocker } from "./request-lock.ts";
import type { RunRepositoryMetadata } from "./run-repository.ts";
import type { ActivityTarget } from "./activity.ts";
import type { SeedOptions } from "./run-start.ts";
import type { RunTiming } from "./run-timing.ts";
import type { PhaseRunner, RunTaskOptions } from "./run-task-types.ts";
import type { EndedRecord } from "./cli-output.ts";
import type { RetryCandidate } from "./retry.ts";
import type { RetryOf } from "./retry-text.ts";
import { parseExecutionConfig } from "./execution-config-validation.ts";
import { gitChildEnv } from "./git-env.ts";
import { hostGit } from "./host-git.ts";
import { gitFailureReason } from "./push-output.ts";
import {
  assertModelSelection,
  namesModel,
  resolveModelSelection,
  selectedModelOptions,
} from "./model-selection.ts";
import { chooseRequestModel } from "./request-model.ts";
import { isMissing } from "./missing-file.ts";
import { isRecord } from "./json-record.ts";

export interface ExecutionConfig {
  runner?: string;
  provider?: string;
  model?: string | null;
  modelSelection?: ModelSelection | null;
  modelSelectionSource?: string;
  readinessOnly?: boolean;
  checkCommands?: unknown;
  setupCommands?: unknown;
  factoryConfigCommit?: string | null;
  handoff?: HandoffConfig;
  authDirectory?: string | null;
  repositoryPath?: string | null;
  branch?: string | null;
  deadlineMinutes?: number;
}

// Unvalidated JSON; `diffBaseOfSavedRun` reads its `startingCommit` and `pullRequestReview` and accepts anything there.
interface SavedState extends SavedDiffBaseInputs {
  executionConfig?: ExecutionConfig;
  coordinatorIdentity?: { dirty?: boolean; commit?: string };
}

export interface HostAccess {
  env?: Record<string, string | undefined>;
  signal: AbortSignal;
  assertActive(repositoryPath: string): unknown;
  reject(reason?: string): unknown;
}

export interface Commands {
  setup: unknown[];
  checks: unknown;
  commit: string | null;
  /** The handoff tier rules; absent where no .factory.json was read, or a saved run predates them. */
  handoff?: HandoffConfig;
}

export interface Writers {
  /** The run's GitHub tracker; every writer can lock a request's conversation. */
  tracker: ConversationLocker;
  activityTracker?: (target: ActivityTarget) => unknown;
  report?: ReportTarget;
  publication?: RunTaskOptions["publication"];
  discussionReader?: RunTaskOptions["discussionReader"];
  identity?: SeedOptions["writerIdentity"];
}

// The engine's request to initialize a run repository: `runTask` hands this to its `initializeRunRepository` option.
export interface RunRepositoryStart {
  startingCommit: string;
  taskId: string;
  record: (metadata: RunRepositoryMetadata) => Promise<void>;
}

// What `executeAdmittedRun` takes besides the admitted run: the options, and what execution inputs, writers and review
// admission produced, with the diff base both imply.
export interface RunInputs {
  options: RunOptions;
  commands: Commands;
  savedExecution: ExecutionConfig | undefined;
  writers: Writers | undefined;
  reviewPullRequest: RunTaskOptions["reviewPullRequest"];
  diffBase: string | undefined;
}

/** The resolved `--repo`. Duplicates the check in the `SandcastlePhaseRunner` constructor (and `--implement-from-main` requires `--repo`), so it is not expected to fire. */
export function resolveRepositoryPath(options: { repositoryPath?: string }) {
  if (!options.repositoryPath) throw new Error("This run requires --repo");
  return resolve(options.repositoryPath);
}

// What `runTask` tells its phase runner factory about the run; every field is absent for a bare `makePhaseRunner` call.
export interface PhaseCorrelation {
  runId?: string;
  checksOnly?: boolean;
  retry?: boolean;
  recordTaskWorkspace?: unknown;
  diffBase?: string;
}

// The injected seams of `executeAdmittedRun` (`makePhaseRunner` stays in `cli.ts`) and the run's summary callbacks.
export interface ExecutionDeps {
  createPhaseRunner: (
    options: RunOptions,
    task: { id: string; request?: unknown; input: { head?: string } },
    stateDirectory: string,
    checks: unknown,
    setup: unknown[],
    correlation: PhaseCorrelation,
  ) => Promise<PhaseRunner>;
  createActivityTracker: (request: { target: ActivityTarget }) => unknown;
  coordinatorIdentity?: unknown;
  reportProcessLifecycle: boolean;
  hostAccess?: HostAccess;
  summarizeInActions: boolean;
  setRequestSummary: (facts: unknown) => void;
  writeRunRecord: WriteRunRecord;
  timing: RunTiming;
}

/** A saved record as the routing, recovery and ended-run readers use it. Every field is optional: a saved run can predate any of them. */
export type SavedRecord = RetryCandidate &
  PublicationSummaryState & {
    taskId: string;
    inputIdentity?: { title?: string; request?: string; head?: string };
    executionConfig?: ExecutionConfig;
    diagnosticsRunIds?: string[];
    report?: { status?: string; body?: string };
    retryOf?: RetryOf;
    currentPhase?: string;
    implementationReport?: { blocker?: string | null } | null;
    coordinatorIdentity?: { dirty?: boolean; commit?: string };
    pullRequestReview?: unknown;
  };

/** A saved record that names its end status, which every record an engine run saved does. */
export type EndedSavedRecord = SavedRecord & EndedRecord;

export const hasEndStatus = (record: SavedRecord): record is EndedSavedRecord =>
  typeof record.status === "string";

/** The saved record this run's engine ended, or undefined when it names another execution or no end status. */
export function endedByThisRun(
  saved: SavedRecord | undefined,
  runId: string,
): EndedSavedRecord | undefined {
  return saved?.diagnosticsRunIds?.includes(runId) && hasEndStatus(saved)
    ? saved
    : undefined;
}

const isOptional = (value: unknown, type: "string" | "number"): boolean =>
  value === undefined || typeof value === type;

const isOptionalObject = (value: unknown): boolean =>
  value === undefined || isRecord(value);

const isOptionalArray = (value: unknown): boolean =>
  value === undefined || Array.isArray(value);

/** Whether a parsed saved record has the container shape its readers rely on: an object whose scalar fields are the right type and whose nested fields are objects or arrays where present. A missing field passes (an older run lacks it); the fields inside a nested object are not checked. Writers: `persist` in run-persistence.ts (the engine's `PersistedState`) and explore.ts (an Explore run's record), both through save-record.ts; abandon.ts adds the operator event. */
export function isSavedRecord(value: unknown): value is SavedRecord {
  return (
    isRecord(value) &&
    typeof value.taskId === "string" &&
    ["status", "failedPhase", "currentHead", "kind"].every((key) =>
      isOptional(value[key], "string"),
    ) &&
    isOptional(value.runNumber, "number") &&
    ["events", "history", "diagnosticsRunIds"].every((key) =>
      isOptionalArray(value[key]),
    ) &&
    [
      "inputIdentity",
      "executionConfig",
      "request",
      "publication",
      "report",
      "retryOf",
      "runRepository",
      "coordinatorIdentity",
    ].every((key) => isOptionalObject(value[key]))
  );
}

/** The saved record of a task, or undefined when none exists. A record that is not valid JSON, or fails `isSavedRecord`, throws: callers treat that as an unreadable record and refuse the run. */
export async function readSavedState(
  stateDirectory: string,
  taskId: string,
): Promise<SavedRecord | undefined> {
  let text;
  try {
    text = await readFile(resolve(stateDirectory, `${taskId}.json`), "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isSavedRecord(parsed))
    throw new Error(
      `The saved record for task ${taskId} has an unexpected shape`,
    );
  return parsed;
}

// A clean recorded coordinator revision with this exact runner blob proves Codex-only
// execution. Unknown revisions (and dirty code) prove nothing. No saved record is rewritten.
export function historicalCodexSelection(state?: SavedState) {
  if (
    state?.executionConfig?.modelSelection ||
    state?.executionConfig?.runner !== "sandcastle" ||
    typeof state.executionConfig.model !== "string" ||
    !state.executionConfig.model.trim() ||
    state.coordinatorIdentity?.dirty !== false ||
    !/^[a-f0-9]{40}$/u.test(state.coordinatorIdentity?.commit ?? "")
  )
    return null;
  try {
    const blob = hostGit(
      fileURLToPath(new URL("..", import.meta.url)),
      "rev-parse",
      "--verify",
      `${state.coordinatorIdentity.commit}:coordinator/sandcastle-runner.mjs`,
    );
    // Codex-only runner shipped at the #163 integration baseline.
    return blob === "bd5b0a8c01b071076765c0398393a7d2a9f75003"
      ? { provider: "codex", model: state.executionConfig.model }
      : null;
  } catch {
    return null;
  }
}

// The commands saved with a checks-failed run. A state from before .factory.json (no `setupCommands`) is refused,
// and so is one that records no check commands.
export function savedCommands(saved: SavedState | undefined, taskId: string) {
  if (!saved)
    throw new Error(`No saved checks-failed state exists for task ${taskId}`);
  if (saved.executionConfig?.readinessOnly === true)
    throw new Error(
      "Saved readiness-only runs cannot be resumed; start a new run or abandon the saved execution",
    );
  const { checkCommands, setupCommands, factoryConfigCommit, handoff } =
    saved.executionConfig ?? {};
  if (!Array.isArray(setupCommands))
    throw new Error(
      `Saved state for task ${taskId} predates .factory.json and records no setup commands; --resume-checks cannot use it`,
    );
  if (!Array.isArray(checkCommands))
    throw new Error(
      `Saved state for task ${taskId} records no check commands; --resume-checks cannot use it`,
    );
  return {
    setup: setupCommands,
    checks: checkCommands,
    commit: factoryConfigCommit ?? null,
    // Left out, not undefined: a resume must equal the saved execution configuration key for key.
    ...(handoff ? { handoff } : {}),
  };
}

// The commit is in the source checkout, fetched from origin when it is not; otherwise a clear error, not a raw
// git failure from whatever reads it first.
export function ensureCommitAvailable(
  repositoryPath: string,
  commit: string,
  label = "Commit",
  access?: HostAccess,
  // Where origin keeps the commit when no branch does: tried after the commit's own sha.
  fallbackRef?: string,
) {
  const present = () => {
    try {
      hostGit(repositoryPath, "cat-file", "-e", `${commit}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };
  if (present()) return;
  let failure: unknown;
  for (const source of [commit, fallbackRef]) {
    if (source === undefined) continue;
    try {
      access?.assertActive(repositoryPath);
      execFileSync(
        "git",
        [
          "fetch",
          ...(access ? ["--no-recurse-submodules"] : []),
          "origin",
          source,
        ],
        {
          cwd: repositoryPath,
          env: gitChildEnv({ ...process.env, ...access?.env }),
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      if (present()) return;
    } catch (error) {
      failure = error;
    }
  }
  if (access && failure !== undefined)
    throw access.reject(gitFailureReason(failure));
  throw new Error(
    `${label} ${commit} is not available in ${repositoryPath} and could not be fetched from origin${fallbackRef ? ` or ${fallbackRef}` : ""}`,
  );
}

// The check and setup commands and the handoff rules come from .factory.json at the run's starting commit, validated
// before any writer, worktree or sandbox exists. A resume uses what was saved with the run; runs using
// the fixture runner without --repo use none.
export const loadConfig = async (repositoryPath: string, commit: string) => ({
  ...(await loadFactoryConfig(
    { commit },
    {
      readFileAtCommit: gitFileReader({
        repositoryPath: resolve(repositoryPath),
      }),
    },
  )),
  commit,
});

// The operation whose footer or default chooses the model of a new run, when no flag names it. A task-file run is not a
// request: it has no default and keeps requiring --model.
function requestOperation(
  kind: "run" | "publication-recovery" | "review",
  options: CliOptions,
) {
  if (options.runner !== "sandcastle" || namesModel(options)) return undefined;
  if (kind === "review") return "review";
  return kind === "run" && options.issue !== undefined
    ? "implement"
    : undefined;
}

// Mutates `options` (modelSelection, its source, model, credentials); returning an immutable result instead is design debt.
// Ordinary runs have a head; reviews and publication recovery may not. Recovery uses saved commands.
export async function resolveExecutionInputs({
  kind,
  options,
  task,
  savedPublication,
  resumePublication,
  stateDirectory,
  hostAccess,
}: {
  options: CliOptions;
  savedPublication?: SavedState;
  resumePublication: boolean;
  stateDirectory: string;
  hostAccess?: HostAccess;
} & (
  | {
      kind: "run";
      task: { id: string; request?: string; input: { head: string } };
    }
  | {
      kind: "publication-recovery";
      task: { id: string; input: { head?: string } };
    }
  | { kind: "review"; task: { id: string } }
)) {
  let commands: Commands = { setup: [], checks: [], commit: null };
  const savedState: SavedState | undefined =
    savedPublication ??
    (options.resumeChecks
      ? await readSavedState(stateDirectory, task.id)
      : undefined);
  const savedExecution = parseExecutionConfig(savedState?.executionConfig);
  const operation = requestOperation(kind, options);
  if (operation)
    // Only an implementation request's own issue is read for a footer; a review takes its default.
    Object.assign(
      options,
      chooseRequestModel(
        options,
        operation,
        kind === "run" ? task.request : undefined,
      ),
    );
  else {
    options.modelSelectionSource = savedExecution?.modelSelectionSource;
    options.modelSelection = resumePublication
      ? (savedExecution!.modelSelection ?? null)
      : resolveModelSelection(options, {
          saved: savedExecution,
          recovery: Boolean(options.resumeChecks),
          historicalSelection: historicalCodexSelection(savedState),
        });
  }
  if (options.modelSelection) {
    assertModelSelection(options.modelSelection);
    Object.assign(
      options,
      selectedModelOptions(options, options.modelSelection),
    );
  } else if (options.resumeChecks || resumePublication)
    options.model = savedExecution?.model ?? undefined;
  if (options.resumeChecks || resumePublication)
    commands = savedCommands(savedState, task.id);
  else if (options.repositoryPath && kind === "run") {
    // --implement-from-main: the main tip; an explicit task: the task's head, which may not be here yet.
    if (!options.implementFromMain)
      ensureCommitAvailable(
        resolve(options.repositoryPath),
        task.input.head,
        "Task head",
        hostAccess,
      );
    commands = await loadConfig(options.repositoryPath, task.input.head);
  }
  return { commands, savedExecution, savedState };
}
