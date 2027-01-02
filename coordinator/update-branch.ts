// `update-branch --pr N`: merges the base into a pull request with a merge commit, tests the merge and pushes it only
// when the target's setup and checks pass (ADR 0009). A conflict goes to one model phase that edits files and nothing
// else; a model that is unsure, a guard that trips, failing checks and a rejected push all end with nothing pushed, a
// comment and `agent:needs-attention`. It is a managed run, as a Review is: the activity tracker sets `agent:in-progress` while it runs and decides `agent:needs-attention` at its end, and a success clears that label only when an earlier update-branch run set it. SIGINT, SIGTERM and the deadline reach it as `dependencies.signal`: a stopped run pushes nothing more and ends like any other. Never a rebase, a force-push, a second branch or a second pull request.
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { admitActivity, type ActivityRequest } from "./activity.ts";
import type { WriteRunRecord } from "./actions-summary.ts";
import type { Writers } from "./execution-inputs.ts";
import { hostGit } from "./host-git.ts";
import { closeAfterStop } from "./update-branch/close.ts";
import {
  type ClosableExecution,
  type CloseOptions,
} from "./execution-cleanup.ts";
import {
  acquireLease,
  releaseLease,
  WAIT_FOR_PRUNE,
  type Lease,
} from "./lease.ts";
import { ensurePrivateDirectory } from "./private-files.ts";
import { codeSpan } from "./markers.ts";
import { composeRunRecord, type UpdateBranchOutcome } from "./run-record.ts";
import { persist } from "./run-persistence.ts";
import { errorMessageText } from "./error-output.ts";
import { stopSignalOf } from "./run-abort.ts";
import {
  ReviewRefusal,
  parseReviewArguments,
  prepareReviewRequest,
} from "./review-request.ts";
import type { TextAuthor, TrustPolicy } from "./trusted-text.ts";
import {
  startUpdateBranchSummary,
  type UpdateBranchSummary,
} from "./update-branch/summary.ts";
import {
  updateBranchComment,
  type UpdateBranchEnd,
} from "./update-branch/comment.ts";
import {
  commitMerge,
  conflictSnapshot,
  ownerChoices,
  remergeDiff,
  resolutionProblem,
  sideHistory,
  startMerge,
  succeeds,
  workflowFilesBrought,
  workflowFilesInMerge,
  type Git,
} from "./update-branch/merge-git.ts";

export const UPDATE_BRANCH_USAGE =
  "Usage: node coordinator/cli.ts update-branch --pr <number> --repo <checkout> [--provider codex|claude --model <model>] [--codex-home <auth directory>] [--claude-token-file <private file>] [--runner sandcastle] [--state-dir <path>] [--deadline-minutes <n>]";

/** The pull request as the tracker reads it: what `review --pr` reads, so both accept the same pull requests. */
export interface UpdateBranchPullRequest {
  number: number;
  url: string;
  draft: boolean;
  title: string;
  body: string;
  state: string;
  branch: string;
  head: string;
  baseBranch: string;
  crossRepository: boolean;
  author?: TextAuthor;
}

export interface UpdateBranchTracker {
  getPullRequest(request: { number: number }): Promise<UpdateBranchPullRequest>;
  createComment(issue: number, body: string): Promise<unknown>;
}

/** What the model phase is given for a conflict. It edits files in `worktree` and nothing else. */
export interface ConflictRequest {
  worktree: string;
  runId: string;
  /** A throwaway local commit holding the conflicted files with their markers, with the head and the base tip as parents:
   * what the model phase starts from. The model never sees `worktree`, which is mid-merge. */
  snapshot: string;
  /** The base's tip, where the target's commands come from. */
  baseTip: string;
  /** Aborts when the run is stopped; the phase stops what it started. */
  signal?: AbortSignal;
  title: string;
  body: string;
  baseBranch: string;
  branch: string;
  /** The conflicted files. */
  files: string[];
  /** What each side did to those files since the two diverged. */
  history: { pullRequest: string; base: string };
  /** Closes the phase's execution, which the phase always does. It saves a stopped run's end first and keeps the lease
   * when the close is not confirmed (ADR 0008), as `runChecks`' `close` does. */
  close(
    execution: ClosableExecution & object,
    options?: CloseOptions,
  ): Promise<void>;
}

export type ConflictAnswer =
  | { result: "resolved" }
  | { result: "needs-human"; file: string; question: string };

export interface UpdateBranchDependencies {
  tracker: UpdateBranchTracker;
  /** The repository's `owner/name`, the target of the label and the run record. */
  repo: string;
  trust: TrustPolicy;
  /** Runs the target's setup and checks on a merge commit; `baseTip` is where the target's commands come from. */
  runChecks(
    commit: string,
    context: {
      baseTip: string;
      runId: string;
      signal?: AbortSignal;
      /** Closes the checks' execution, which the checks always do. A stopped run saves its end first, as a close can
       * outlast a CI runner's grace period, and a close that is not confirmed keeps the lease (ADR 0008). */
      close(execution: ClosableExecution & object): Promise<void>;
    },
  ): Promise<{ passed: boolean; detail?: string }>;
  /** The model phase for a conflict; absent where no model phase is available, which ends the run `needs-human`. */
  resolveConflict?(request: ConflictRequest): Promise<ConflictAnswer>;
  writeRunRecord: WriteRunRecord;
  /** The model the conflict phase uses, saved with the run; absent where there is none. */
  modelSelection?: { provider: string; model: string };
  /** Where the choice came from: the command line or the operation's default. */
  modelSelectionSource?: string;
  /** The identity the run's writers act as, saved in the run state as every run's is. */
  writerIdentity?: Writers["identity"];
  /** The activity labels of the run: `agent:in-progress` while it runs, `agent:needs-attention` from its end. Absent,
   * the run saves one record at its end and touches no label (a run in an alternate state directory still passes it,
   * and the tracker skips visibly). */
  activity?: ActivityRequest;
  /** Aborts when the run is stopped from outside (SIGINT, SIGTERM, the overall deadline). A stopped run pushes
   * nothing it had not pushed already, ends `needs-human` and cleans up as any end does. */
  signal?: AbortSignal;
  /** Git that reaches GitHub (a fetch or the push); the default is host git, production passes the guarded one. */
  network?(cwd: string, args: string[]): Promise<unknown> | unknown;
}

const EXIT: Record<UpdateBranchOutcome, number> = {
  "up-to-date": 0,
  updated: 0,
  "needs-human": 3,
  "push-rejected": 3,
  "checks-failed": 2,
};

/** The options of `update-branch`: those of `review --pr`, which accepts the same pull requests, but not a replay. */
export function parseUpdateBranchArguments(args: string[]) {
  for (const option of args)
    if (option === "--replay" || option === "--head")
      throw new Error(
        `${option} is not accepted by update-branch. ${UPDATE_BRANCH_USAGE}`,
      );
  const { pullRequest, runArguments } = parseReviewArguments(args);
  return { pullRequest, runArguments };
}

/**
 * Brings a pull request up to date with its base.
 *   -> { exitCode, outcome, record }
 * A refused request throws `ReviewRefusal` before any lease, the codes `review --pr` refuses with.
 */
export async function runUpdateBranch(
  request: UpdateBranchRequest,
  dependencies: UpdateBranchDependencies,
) {
  const runId = `update-branch-${request.pullRequest}-${randomBytes(4).toString("hex")}`;
  // The run's summary, saved at its end whatever the end: with the outcome `conclude` reached, else (a lease or admission
  // failure, an error before the end) with none, as a Review that fails before its end saves one.
  const summary = startUpdateBranchSummary({
    stateDirectory: request.stateDirectory,
    runId,
    repo: dependencies.repo,
    pullRequest: request.pullRequest,
  });
  try {
    return await admitAndUpdate(runId, request, dependencies, summary);
  } catch (error) {
    // A refusal is no run (it has no run record or lease), as for a Review: it saves no summary.
    if (!(error instanceof ReviewRefusal)) await summary.record(null);
    throw error;
  }
}

interface UpdateBranchRequest {
  pullRequest: number;
  repositoryPath: string;
  stateDirectory: string;
  /** The origin's `owner/name`, which confirms a pull request's saved run. */
  repository?: string;
}

async function admitAndUpdate(
  runId: string,
  {
    pullRequest: number,
    repositoryPath,
    stateDirectory,
    repository,
  }: UpdateBranchRequest,
  dependencies: UpdateBranchDependencies,
  summary: UpdateBranchSummary,
) {
  const { pullRequest } = await prepareReviewRequest({
    pullRequest: number,
    taskId: runId,
    tracker: dependencies.tracker,
    repository,
    stateDirectory,
    trust: dependencies.trust,
  });
  ensurePrivateDirectory(stateDirectory);
  const lease = await acquireLease(stateDirectory, runId, repository, {
    ...WAIT_FOR_PRUNE,
    signal: dependencies.signal,
  });
  let activity: Awaited<ReturnType<typeof admitActivity>> | undefined;
  try {
    // Admission under the lease, as a Review's: the record is saved as `running` with the activity attempt before the
    // merge starts, so a killed run leaves a record `status` shows and `abandon` clears.
    const saved: SavedUpdateBranch = {
      kind: "update-branch",
      taskId: runId,
      runId,
      repo: dependencies.repo,
      pullRequest: number,
      status: "running",
    };
    if (dependencies.activity) {
      const statePath = join(stateDirectory, `${runId}.json`);
      activity = await admitActivity({
        activity: dependencies.activity,
        stateDirectory,
        taskId: runId,
        statePath,
        persist,
      });
      await activity.accept(saved);
    }
    return await update({
      runId,
      pullRequest: pullRequest as UpdateBranchPullRequest,
      repositoryPath,
      stateDirectory,
      dependencies,
      saved,
      summary,
      lease,
    });
  } finally {
    try {
      // Still under the lease, from the saved end: removes `agent:in-progress` and decides `agent:needs-attention`.
      // Contained: a label failure is a warning and changes nothing else.
      await activity?.finalize();
    } finally {
      await releaseLease(lease, runId);
    }
  }
}

// The App has no Workflows permission, so a merge that changes workflow files cannot be pushed.
function workflowEnd(baseBranch: string, files: string[]): UpdateBranchEnd {
  return {
    outcome: "needs-human",
    reason: `Merging \`${baseBranch}\` would change ${files.map((file) => `\`${file}\``).join(", ")}, and the GitHub App has no Workflows permission to push that. Merge the base into this branch by hand.`,
  };
}

/** The record of the run, which the activity tracker holds and saves too: it is changed in place, never copied. */
interface SavedUpdateBranch extends Record<string, unknown> {
  kind: "update-branch";
  taskId: string;
  runId: string;
  /** `running` from admission until the end, which saves the outcome in its place. */
  status?: string;
  /** Set when the checks' or the conflict phase's close was not confirmed: the lease is kept with the same text. */
  cleanupError?: string;
}

// The run was stopped from outside. Reached only before the push, so nothing was pushed.
function stoppedEnd(reason: unknown): Ended {
  const stopSignal = stopSignalOf(reason);
  if (stopSignal)
    return { end: { outcome: "needs-human", cancelled: stopSignal } };
  return {
    end: {
      outcome: "needs-human",
      reason: `The run was stopped before it pushed (${errorMessageText(reason)}), so the branch is as it was.`,
    },
  };
}

/** The run's record with its end in place of `running`; changed in place, never copied. */
function endedRecord(
  saved: SavedUpdateBranch,
  end: UpdateBranchEnd,
  dependencies: UpdateBranchDependencies,
  pullRequest: number,
  {
    head,
    baseTip,
    phases,
  }: { head?: string; baseTip?: string; phases: string[] },
) {
  const conflictResolved =
    end.outcome === "updated" && end.conflicted.length > 0;
  // The end replaces `running` with the outcome: an ended record has no engine status.
  delete saved.status;
  return Object.assign(saved, {
    repo: dependencies.repo,
    pullRequest,
    startingCommit: head,
    baseTip,
    phases,
    ...(dependencies.modelSelection && {
      executionConfig: {
        modelSelection: dependencies.modelSelection,
        modelSelectionSource: dependencies.modelSelectionSource,
      },
    }),
    updateBranch: { conflictResolved, outcome: end.outcome },
    // As the engine saves it: visible, never silent, `none` recorded explicitly.
    ...(dependencies.writerIdentity && {
      writerIdentity: {
        mode: dependencies.writerIdentity.mode,
        login:
          dependencies.writerIdentity.mode === "none"
            ? null
            : (dependencies.writerIdentity.login ?? null),
      },
    }),
  });
}

interface Ended {
  end: UpdateBranchEnd;
}

async function update({
  runId,
  pullRequest,
  repositoryPath,
  stateDirectory,
  dependencies,
  saved,
  summary,
  lease,
}: {
  runId: string;
  pullRequest: UpdateBranchPullRequest;
  repositoryPath: string;
  stateDirectory: string;
  dependencies: UpdateBranchDependencies;
  saved: SavedUpdateBranch;
  summary: UpdateBranchSummary;
  lease: Lease;
}) {
  const git: Git = hostGit;
  const network =
    dependencies.network ??
    ((cwd: string, args: string[]) => hostGit(cwd, ...args));
  const { signal } = dependencies;
  const phases = ["merge"];
  const facts: { head?: string; baseTip?: string } = {};
  const worktree = join(stateDirectory, "update-branch", runId);
  let worktreeAdded = false;
  let ended: Ended;
  // Set just before the push is attempted: from then on the run is no longer a run that pushed nothing.
  let pushAttempted = false;
  try {
    ended = await merge();
  } catch (error) {
    // A failure of the run's own machinery: nothing was pushed unless the push itself is what failed.
    ended =
      signal?.aborted && !pushAttempted
        ? stoppedEnd(signal.reason)
        : {
            end: {
              outcome: "needs-human",
              reason: `The update stopped on an error: ${errorMessageText(error)}`,
            },
          };
  } finally {
    if (worktreeAdded) {
      succeeds(git, repositoryPath, "worktree", "remove", "--force", worktree);
      succeeds(git, repositoryPath, "worktree", "prune");
    }
  }
  return await conclude(ended);

  // A stopped run goes no further: each step that would change something checks first.
  function checkpoint() {
    signal?.throwIfAborted();
  }

  async function merge(): Promise<Ended> {
    const { branch, baseBranch } = pullRequest;
    // The head is the one the pull request had when the run started; the base tip is read now, once.
    const head = pullRequest.head;
    checkpoint();
    await network(repositoryPath, [
      "fetch",
      "origin",
      `refs/heads/${baseBranch}`,
    ]);
    checkpoint();
    const baseTip = git(
      repositoryPath,
      "rev-parse",
      "--verify",
      "FETCH_HEAD^{commit}",
    );
    if (!succeeds(git, repositoryPath, "cat-file", "-e", `${head}^{commit}`))
      await network(repositoryPath, [
        "fetch",
        "origin",
        `refs/heads/${branch}`,
      ]);
    git(repositoryPath, "cat-file", "-e", `${head}^{commit}`);
    facts.head = head;
    facts.baseTip = baseTip;
    if (
      succeeds(
        git,
        repositoryPath,
        "merge-base",
        "--is-ancestor",
        baseTip,
        head,
      )
    )
      return { end: { outcome: "up-to-date", baseBranch } };
    const mergeBase = git(repositoryPath, "merge-base", head, baseTip);
    // The App has no Workflows permission, so a merge that brings workflow changes cannot be pushed.
    const workflows = workflowFilesBrought(git, repositoryPath, {
      head,
      baseTip,
      mergeBase,
    });
    if (workflows.length) return { end: workflowEnd(baseBranch, workflows) };
    checkpoint();
    await mkdir(join(stateDirectory, "update-branch"), { recursive: true });
    git(repositoryPath, "worktree", "add", "--detach", worktree, head);
    worktreeAdded = true;
    const conflicted = startMerge(git, worktree, baseTip);
    // The same check on the merge's result: it also sees what git's rename detection carried into a workflow file.
    const merged = workflowFilesInMerge(git, worktree);
    if (merged.length) return { end: workflowEnd(baseBranch, merged) };
    if (conflicted.length) {
      // Binary files and files deleted on one side are choices, not text to combine: they go to the owner unasked.
      const choices = ownerChoices(git, worktree, conflicted);
      if (choices.length)
        return {
          end: {
            outcome: "needs-human",
            reason: `Merging \`${baseBranch}\` conflicts where a choice is needed, not text to combine, so no model was asked: ${choices.map(({ file, kind }) => `\`${file}\` (${kind})`).join(", ")}.`,
          },
        };
      if (!dependencies.resolveConflict)
        return {
          end: {
            outcome: "needs-human",
            reason: `Merging \`${baseBranch}\` conflicts in ${conflicted.map((file) => `\`${file}\``).join(", ")}, and no model phase is available to resolve it.`,
          },
        };
      checkpoint();
      phases.push("conflict-resolution");
      const snapshot = conflictSnapshot(git, repositoryPath, worktree, {
        head,
        baseTip,
        conflicted,
        scratch: `${worktree}-snapshot`,
      });
      const answer = await dependencies.resolveConflict({
        close: closeSavingStop,
        worktree,
        runId,
        snapshot,
        baseTip,
        signal,
        title: pullRequest.title,
        body: pullRequest.body,
        baseBranch,
        branch,
        files: conflicted,
        history: sideHistory(git, repositoryPath, {
          mergeBase,
          head,
          baseTip,
          files: conflicted,
        }),
      });
      // A phase that was stopped may still have answered: a stopped run goes no further.
      checkpoint();
      if (answer.result === "needs-human")
        return {
          end: {
            outcome: "needs-human",
            reason: `The model could not resolve the conflict in ${codeSpan(answer.file)} with confidence.`,
            question: answer.question,
          },
        };
      const problem = resolutionProblem(git, worktree, {
        head,
        baseTip,
        conflicted,
      });
      if (problem)
        return {
          end: {
            outcome: "needs-human",
            reason: `The resolution was not pushed: ${problem}.`,
          },
        };
    }
    const commit = commitMerge(git, worktree, {
      head,
      baseTip,
      message: `Merge branch '${baseBranch}' into ${branch}${conflicted.length ? `\n\nConflicts:\n${conflicted.map((file) => `\t${file}`).join("\n")}` : ""}`,
    });
    checkpoint();
    const checked = await dependencies.runChecks(commit, {
      baseTip,
      runId,
      signal,
      close: closeSavingStop,
    });
    // Green checks of a stopped run are not a reason to push.
    checkpoint();
    if (!checked.passed)
      return {
        end: {
          outcome: "checks-failed",
          detail: checked.detail ?? "The setup or checks failed.",
        },
      };
    // From here the push may reach GitHub, so a stop no longer means that nothing was pushed: the push runs to its end
    // and the report follows what it did.
    pushAttempted = true;
    // An ordinary push of a descendant of the head; the lease only adds that a branch that moved during the run, or
    // was rewound, is refused rather than overwritten.
    try {
      await network(repositoryPath, [
        "push",
        "--no-verify",
        "--recurse-submodules=no",
        "--porcelain",
        `--force-with-lease=refs/heads/${branch}:${head}`,
        "origin",
        `${commit}:refs/heads/${branch}`,
      ]);
    } catch (error) {
      return {
        end: { outcome: "push-rejected", detail: errorMessageText(error) },
      };
    }
    return {
      end: {
        outcome: "updated",
        baseBranch,
        commit,
        conflicted,
        // The push is done: the diff is only for the comment, and failing to read it must not undo the outcome.
        remergeDiff: conflicted.length ? readRemergeDiff(commit) : "",
      },
    };
  }

  function readRemergeDiff(commit: string) {
    try {
      return remergeDiff(git, worktree, commit);
    } catch (error) {
      return `The resolution could not be shown: ${errorMessageText(error)}`;
    }
  }

  function closeSavingStop(
    execution: ClosableExecution & object,
    options?: CloseOptions,
  ) {
    return closeAfterStop(execution, options, {
      signal,
      lease,
      saved,
      saveStop: () => saveEnd(stoppedEnd(signal?.reason)),
    });
  }

  // Replaces `running` with the end in the run's record, and saves it.
  async function saveEnd({ end }: Ended) {
    const state = endedRecord(saved, end, dependencies, pullRequest.number, {
      ...facts,
      phases,
    });
    await persist(join(stateDirectory, `${runId}.json`), state);
    return state;
  }

  async function conclude(result: Ended) {
    const { end } = result;
    const state = await saveEnd(result);
    const record = composeRunRecord(state);
    try {
      await dependencies.tracker.createComment(
        pullRequest.number,
        updateBranchComment(runId, end),
      );
    } finally {
      await summary.record(end.outcome);
      await dependencies.writeRunRecord(record);
    }
    return { exitCode: EXIT[end.outcome], outcome: end.outcome, record };
  }
}
