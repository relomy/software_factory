// The `update-branch` command: reads the options, builds the production dependencies of `runUpdateBranch` from the
// writer session, and returns the CLI exit code. A refusal prints its message and exits 4, as `review` does.
import { resolve } from "node:path";
import { parseOptions, type CliOptions } from "./cli-options.ts";
import type { WriteRunRecord } from "./actions-summary.ts";
import { diffBaseOfSavedRun } from "./diff-base.ts";
import { defaultStateDirectory } from "./engine.ts";
import { closeExecution } from "./execution-cleanup.ts";
import { loadConfig } from "./execution-inputs.ts";
import type { ExecutionDeps, Writers } from "./execution-inputs.ts";
import { hostGit, repositorySlug } from "./host-git.ts";
import {
  assertModelSelection,
  namesModel,
  resolveModelSelection,
  selectedModelOptions,
} from "./model-selection.ts";
import { chooseRequestModel } from "./request-model.ts";
import { conflictResolver } from "./update-branch-conflict.ts";
import { createGuardedGit } from "./publication.ts";
import { issueActivity } from "./source-association-request.ts";
import { REVIEW_REFUSAL_EXIT_CODE, ReviewRefusal } from "./review-request.ts";
import { trustPolicyOf } from "./trusted-text.ts";
import {
  parseUpdateBranchArguments,
  runUpdateBranch,
  type UpdateBranchDependencies,
  type UpdateBranchTracker,
} from "./update-branch.ts";
import type { ActiveWriterSession, WriterSession } from "./writer-session.ts";
import { errorMessageText } from "./error-output.ts";
import { installRunAbort } from "./run-abort.ts";

type ActiveSession = ActiveWriterSession;

interface CommandDependencies {
  session: WriterSession;
  createWriters: (options: {
    repositoryPath: string;
    issue?: number;
    diagnosticsDirectory: string;
    closesIssue?: number;
  }) => Promise<Writers>;
  createPhaseRunner: ExecutionDeps["createPhaseRunner"];
  writeRunRecord: WriteRunRecord;
  /** The label transport for a pull request the writers' own tracker is not bound to; as `review --pr` is given. */
  createActivityTracker: Parameters<
    typeof issueActivity
  >[0]["createActivityTracker"];
}

/**
 * The run's diff base (`diff-base.ts`) for every sandbox it opens: the base tip that was merged in. After the merge the
 * pull request's own change is measured from it: a Review of the updated pull request takes the merge-base of its head
 * and the target tip, and that is the tip itself once the merge has brought it in. The rule is the Review's, applied to
 * that comparison, so what counts as a usable commit stays in one place; it is unset when the tip is not a full hash.
 * The tip is in the object store every sandbox's worktree shares with the checkout, and it is the snapshot's parent.
 */
const mergedBaseDiffBase = (baseTip: string) =>
  diffBaseOfSavedRun({ pullRequestReview: { mergeBase: baseTip } });

/**
 * The model of a conflict and the phase that runs it, for a Sandcastle run: the command line's model, else the
 * operation's default (ADR 0017). The phase gets that provider's credential and nothing else: the runner has no GitHub
 * credential to give it. A run with no Sandcastle runner has no model phase, so a conflict ends `needs-human`.
 */
export function conflictPhase({
  options,
  pullRequest,
  repositoryPath,
  stateDirectory,
  createPhaseRunner,
}: {
  options: CliOptions;
  pullRequest: number;
  repositoryPath: string;
  stateDirectory: string;
  createPhaseRunner: ExecutionDeps["createPhaseRunner"];
}): Partial<
  Pick<
    UpdateBranchDependencies,
    "resolveConflict" | "modelSelection" | "modelSelectionSource"
  >
> {
  if (options.runner !== "sandcastle") return {};
  let chosen;
  if (namesModel(options))
    chosen = {
      modelSelection: resolveModelSelection(
        options,
      ) as CliOptions["modelSelection"],
      modelSelectionSource: undefined,
    };
  else
    try {
      chosen = chooseRequestModel(options, "update-branch");
    } catch (error) {
      // Only a conflict needs a model, so a missing credential stops a conflict, not a run that never reaches one.
      return { resolveConflict: () => Promise.reject(error) };
    }
  const { modelSelection, modelSelectionSource } = chosen;
  assertModelSelection(modelSelection);
  const phaseOptions = {
    ...options,
    ...selectedModelOptions(options, modelSelection),
    modelSelection,
    modelSelectionSource,
    repositoryPath,
    issue: undefined,
    routeSavedState: false,
    recoverPublication: false,
    implementFromMain: false,
    reviewPullRequest: pullRequest,
  };
  return {
    modelSelection,
    modelSelectionSource,
    resolveConflict: conflictResolver({
      git: hostGit,
      deadlineMinutes: options.deadlineMinutes,
      // The runner insists on the target's check commands, though this phase runs none and no setup: they come from
      // the base tip, as the checks' do.
      createRunner: async (task, branch, baseTip) =>
        createPhaseRunner(
          { ...phaseOptions, branch } as Parameters<
            typeof createPhaseRunner
          >[0],
          task,
          stateDirectory,
          (await loadConfig(repositoryPath, baseTip)).checks,
          [],
          { runId: task.id, diffBase: mergedBaseDiffBase(baseTip) },
        ),
    }),
  };
}

/** The runner that sets up and checks one commit of the merge, on a branch of its own, with no model phase. */
export function openChecksRunner({
  options,
  pullRequest,
  repositoryPath,
  stateDirectory,
  createPhaseRunner,
  commands,
  commit,
  baseTip,
  runId,
}: {
  options: CliOptions;
  pullRequest: number;
  repositoryPath: string;
  stateDirectory: string;
  createPhaseRunner: ExecutionDeps["createPhaseRunner"];
  commands: { checks: unknown; setup: unknown[] };
  commit: string;
  baseTip: string;
  runId: string;
}) {
  return createPhaseRunner(
    {
      ...options,
      repositoryPath,
      issue: undefined,
      routeSavedState: false,
      recoverPublication: false,
      implementFromMain: false,
      reviewPullRequest: pullRequest,
      branch: `factory/${runId}`,
    },
    {
      id: runId,
      request: "Check the merge of a pull request's base into its branch.",
      input: { head: commit },
    },
    stateDirectory,
    commands.checks,
    commands.setup,
    { runId, checksOnly: true, diffBase: mergedBaseDiffBase(baseTip) },
  );
}

// The git header a session with an explicit credential pushes with, as the publication builds it.
function credentialEnvironment(session: ActiveSession): Record<string, string> {
  const token =
    session.mode === "explicit-credential" ? session.secrets()[0] : undefined;
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.extraHeader",
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
  };
}

// The activity of a Review's run, with the clearing of `agent:needs-attention` changed to update-branch's own rule.
function updateBranchActivity({
  clearAttention: _review,
  ...activity
}: ReturnType<typeof issueActivity>) {
  return { ...activity, clearOwnAttention: true };
}

export async function runUpdateBranchCommand(
  args: string[],
  {
    session,
    createWriters,
    createPhaseRunner,
    writeRunRecord,
    createActivityTracker,
  }: CommandDependencies,
) {
  const { pullRequest, runArguments } = parseUpdateBranchArguments(args);
  const options = parseOptions(runArguments);
  if (!options.repositoryPath) throw new Error("update-branch requires --repo");
  if (session.mode === "none")
    throw new Error("update-branch writes to GitHub, so it needs a writer");
  const repositoryPath = resolve(options.repositoryPath);
  const stateDirectory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  const repo = repositorySlug(repositoryPath);
  if (!repo) throw new Error("update-branch could not read the repository");
  const writers = await createWriters({
    repositoryPath,
    issue: pullRequest,
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics"),
    closesIssue: undefined,
  });
  const conflict = conflictPhase({
    options,
    pullRequest,
    repositoryPath,
    stateDirectory,
    createPhaseRunner,
  });
  const guarded = createGuardedGit({
    repositoryPath,
    remote: "origin",
    env: credentialEnvironment(session),
    access: session.gitAccess,
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics"),
    secrets: session.secrets,
  });
  // As Review: SIGINT, SIGTERM and the overall deadline stop the work, and the handlers go when the run ends.
  const abort = installRunAbort({ deadlineMinutes: options.deadlineMinutes });
  try {
    const result = await runUpdateBranch(
      { pullRequest, repositoryPath, stateDirectory, repository: repo },
      {
        tracker: writers.tracker as typeof writers.tracker &
          UpdateBranchTracker,
        repo,
        trust: trustPolicyOf(writers.identity),
        writeRunRecord,
        writerIdentity: writers.identity,
        signal: abort.signal,
        // The labels of a Review's run: `agent:in-progress` while it runs, attention from its saved end. Unlike a Review,
        // it clears `agent:needs-attention` only when an earlier update-branch run added it.
        activity: updateBranchActivity(
          issueActivity({
            options: { ...options, reviewPullRequest: pullRequest },
            writers,
            sourceIssue: undefined,
            createActivityTracker,
          }),
        ),
        ...conflict,
        network: async (cwd, gitArguments) =>
          (
            await guarded(gitArguments as [string, ...string[]], cwd, {
              transport:
                gitArguments[0] === "push" ? "validated-push" : "ordinary",
            })
          ).stdout,
        // The target's commands come from the base tip, never from the pull request, as a review's do.
        runChecks: async (commit, { baseTip, runId, signal }) => {
          const commands = await loadConfig(repositoryPath, baseTip);
          const runner = await openChecksRunner({
            options,
            pullRequest,
            repositoryPath,
            stateDirectory,
            createPhaseRunner,
            commands,
            commit,
            baseTip,
            runId,
          });
          try {
            const checked = (await runner.run("checks", {
              head: commit,
              currentHead: commit,
              observation: undefined,
              recordSourceGitNotes: () => undefined,
              signal,
            })) as { result?: string; findings?: string[] };
            return {
              passed: checked.result === "passed",
              detail: checked.findings?.join("\n"),
            };
          } finally {
            await closeExecution(runner);
          }
        },
      },
    );
    return result.exitCode;
  } catch (error) {
    if (!(error instanceof ReviewRefusal)) throw error;
    console.error(errorMessageText(error));
    return REVIEW_REFUSAL_EXIT_CODE;
  } finally {
    abort.dispose();
  }
}
