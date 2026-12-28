// The commits a run left on its task branch when it reached its deadline. The run pushes them to its draft pull
// request, where a note says they passed neither the coordinator's final checks nor the hook gate, and records them in
// the saved run for the ended-run report. Only committed work is pushed. Every failure is recorded and none is thrown:
// the run has already ended, and the report still names the commits and where they are.
import { errorMessageText } from "./error-output.ts";
import { stopCodeOf } from "./stop-code.ts";

/** The push has its own limit: the run's deadline has already passed. */
export const UNPUSHED_PUSH_LIMIT_MS = 60_000;

/** The note on the pull request has a limit too: a call that hangs must not hold up the end of the run. */
export const UNPUSHED_NOTE_LIMIT_MS = 60_000;

/** One commit on the task branch that the pull request does not hold. */
interface UnpushedCommit {
  sha: string;
  subject: string;
}

/**
 * What the saved run records of those commits; read by the ended-run report. `push` is `pushed` once they reached the
 * pull request's branch, else `failed` with the reason.
 */
export interface UnpushedCommits {
  commits: UnpushedCommit[];
  branch: string;
  taskRef: string;
  workspace?: string;
  push: { status: "pushed" } | { status: "failed"; error: string };
  note?: { status: "posted" } | { status: "failed"; error: string };
}

interface PullRequest {
  number?: number;
  url?: string;
}

/** The run repository as the saved run records it: `RunRepositoryMetadata` in `run-repository.ts`. */
interface RecordedRepository {
  repositoryPath: string;
  taskRef: string;
  taskWorkspace?: string;
  sourcePath?: string;
  sourceCommonDirectory?: string;
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

function isRecordedRepository(value: unknown): value is RecordedRepository {
  return (
    typeof value === "object" &&
    value !== null &&
    "repositoryPath" in value &&
    isText(value.repositoryPath) &&
    "taskRef" in value &&
    isText(value.taskRef)
  );
}

/** What the rescue reads of the git writer. A writer without these methods leaves the commits unread. */
export interface RescueGit {
  unpushedCommits?: (request: {
    ancestor: string;
    runRepository: RecordedRepository;
  }) => Promise<UnpushedCommit[]>;
  pushUnchecked?: (request: {
    branch: string;
    commit: string;
    expectedRemoteSha: string;
    runRepository: RecordedRepository;
    timeoutMs: number;
  }) => Promise<unknown>;
}

/** What the rescue reads of the tracker: the method that posts a comment on the pull request. */
interface RescueTracker {
  postReviewComment: (request: {
    pullRequest: PullRequest;
    marker: string;
    body: string;
  }) => Promise<unknown>;
}

function canComment(tracker: unknown): tracker is RescueTracker {
  return (
    typeof tracker === "object" &&
    tracker !== null &&
    "postReviewComment" in tracker &&
    typeof tracker.postReviewComment === "function"
  );
}

interface RescueWriters {
  git?: RescueGit;
  tracker?: unknown;
}

interface RescueState {
  runRepository?: unknown;
  /** Set for a run that reviews an existing pull request; its commits are not the run's to push. */
  pullRequestReview?: unknown;
  publication?: {
    branch?: string;
    commit?: string;
    pullRequest?: PullRequest | null;
  } | null;
  unpushedCommits?: UnpushedCommits;
  /** The reviewer's commit the review left unpushed; the deadline push pushes it too. */
  unpushedReviewCommit?: unknown;
}

/** "1 commit" or "N commits": how the note and both reports count the commits. */
export function describeCommits(commits: readonly unknown[]) {
  return `${commits.length} commit${commits.length === 1 ? "" : "s"}`;
}

/** One commit as the note and both reports list it: its short sha and its subject. */
export function commitLine({ sha, subject }: UnpushedCommit) {
  return `${sha.slice(0, 7)} ${subject}`;
}

export function unpushedCommitsMarker(taskId: string) {
  return `<!-- software-factory-unpushed-commits:${taskId} -->`;
}

function noteBody(marker: string, commits: UnpushedCommit[]) {
  return [
    marker,
    "",
    `The run reached its deadline with ${describeCommits(commits)} that had not been pushed. They are now on this branch. They have not passed the coordinator's final checks or the hook gate, and the pull request stays a draft. CI tests them.`,
    "",
    ...commits.map((commit) => `- ${commitLine(commit)}`),
    "",
  ].join("\n");
}

/**
 * Records the commits on the task ref after the published commit and pushes them to the draft pull request. Does
 * nothing for a run that has no pull request or no such commits, and for a pull request review run, whose pull request
 * is not a draft this run opened. Never throws.
 */
export async function rescueUnpushedCommits({
  publication,
  task,
  state,
  signal,
  noteLimitMs = UNPUSHED_NOTE_LIMIT_MS,
}: {
  publication: RescueWriters | undefined;
  task: { id: string };
  state: RescueState;
  /** The run's abort signal: only its own deadline starts a rescue. */
  signal: AbortSignal | undefined;
  /** How long the note may take; a test shortens it. */
  noteLimitMs?: number;
}) {
  const { branch, commit: published, pullRequest } = state.publication ?? {};
  const git = publication?.git;
  if (
    state.pullRequestReview ||
    !signal?.aborted ||
    stopCodeOf(signal.reason) !== "timeout" ||
    !git?.unpushedCommits ||
    !git.pushUnchecked ||
    !branch ||
    !published ||
    !pullRequest
  )
    return;
  const repository = state.runRepository;
  if (!isRecordedRepository(repository)) return;
  let commits: UnpushedCommit[];
  try {
    commits = await git.unpushedCommits({
      ancestor: published,
      runRepository: repository,
    });
  } catch {
    return;
  }
  const last = commits.at(-1);
  if (!last) return;
  const record: UnpushedCommits = {
    commits,
    branch,
    taskRef: repository.taskRef,
    ...(repository.taskWorkspace
      ? { workspace: repository.taskWorkspace }
      : {}),
    push: { status: "pushed" },
  };
  state.unpushedCommits = record;
  try {
    await git.pushUnchecked({
      branch,
      commit: last.sha,
      expectedRemoteSha: published,
      runRepository: repository,
      timeoutMs: UNPUSHED_PUSH_LIMIT_MS,
    });
  } catch (error) {
    record.push = { status: "failed", error: errorMessageText(error) };
    return;
  }
  // The report would otherwise also say the reviewer's commit was not pushed.
  state.unpushedReviewCommit = undefined;
  const tracker = publication?.tracker;
  if (!canComment(tracker)) return;
  const marker = unpushedCommitsMarker(task.id);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      tracker.postReviewComment({
        pullRequest,
        marker,
        body: noteBody(marker, commits),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`the note took longer than ${noteLimitMs} ms`)),
          noteLimitMs,
        );
      }),
    ]);
    record.note = { status: "posted" };
  } catch (error) {
    record.note = { status: "failed", error: errorMessageText(error) };
  } finally {
    clearTimeout(timer);
  }
}
