// Publishing the draft pull request of a run: read the remote branch, take the lease, push, verify, then find or
// create the draft pull request (ADR 0001 order), and the body of a reviewed one. A recovery also accepts a branch
// still at the run's starting commit, the task branch reservation (`branch-reservation.ts`). Private to
// `coordinator/publication.ts`, which re-exports these.

import { diffBaseOfSavedRun, type SavedDiffBaseInputs } from "../diff-base.ts";
import {
  pullRequestBody,
  repairedBody,
  runMarker,
  splitAtRunMarker,
  splitSupersededLine,
  type PublishTask,
} from "./pull-request-body.ts";
import { withTextHash } from "./text-hash.ts";
import {
  InvalidPrTitle,
  type SavedTitleCheck,
  type TitleCheck,
} from "../invalid-pr-title.ts";
import {
  workflowPaths,
  WorkflowFilesNeedHuman,
} from "../workflow-files-need-human.ts";
import type { ChangedFile } from "./git-publisher.ts";

export type PullRequest = {
  number: number;
  state?: string;
  head?: string;
  baseBranch?: string;
  crossRepository?: boolean;
  draft?: boolean;
  body?: string;
  superseded?: { number: number; url: string }[];
};

interface PublicationTracker {
  findPullRequest: (request: {
    branch: string;
    marker: string;
    recovery?: boolean;
  }) => Promise<PullRequest | null | undefined>;
  createDraftPullRequest: (request: {
    branch: string;
    base: string;
    title: string;
    body: string;
  }) => Promise<PullRequest>;
}

interface PublicationRunRepository {
  repositoryPath: string;
}

interface PublicationGit {
  changedFiles: (request: {
    startingCommit: string;
    commit: string;
    runRepository?: PublicationRunRepository;
  }) => Promise<ChangedFile[]>;
  remoteBranchSha: (request: {
    branch: string;
    runRepository?: PublicationRunRepository;
    recovery?: boolean;
  }) => Promise<string | null>;
  publishBranch: (request: {
    branch: string;
    commit: string;
    startingCommit: string;
    expectedRemoteSha?: string | null;
    requireAbsent?: boolean;
    recovery?: boolean;
    runRepository?: PublicationRunRepository;
    setupCommands?: string[];
    diffBase?: string;
    onPush?: () => Promise<void>;
  }) => Promise<unknown>;
}

export interface Publication {
  git: PublicationGit;
  tracker: PublicationTracker;
  base?: string;
  closes?: string;
  // The target's `commit-msg` hook verdict on a pull request title as of the starting commit: undefined when it
  // accepts the title or the target has none, otherwise the hook's output. Absent when nothing checks titles.
  checkTitle?: TitleCheck;
}

type PublishedPullRequest = {
  branch?: string;
  commit?: string;
  startingCommit?: string;
  pullRequest?: PullRequest | null;
};

// Saved run state, not validated on load; `diffBaseOfSavedRun` reads `pullRequestReview` and accepts anything there.
export interface PublishState extends SavedDiffBaseInputs {
  publication?: PublishedPullRequest;
  // What the commits to publish change, saved for the handoff tier with the head it describes.
  publishedChanges?: { head: string; files: ChangedFile[] };
  currentHead: string;
  startingCommit?: string;
  runRepository?: PublicationRunRepository;
  executionConfig?: { setupCommands?: string[] } & Record<string, unknown>;
  prTitle?: unknown;
  prBody?: unknown;
  // Warnings for the run report: each repair of the pull request body's issue references.
  prBodyRepairs?: string[];
  // The pull request title check: absent in a run saved before it was recorded, or with no title check configured.
  titleCheck?: SavedTitleCheck;
}

// Asks the title check, if any, and saves a passed or not-checked verdict; a rejection ends the run.
async function recordTitleCheck(
  state: PublishState,
  title: string,
  startingCommit: string,
  checkTitle: TitleCheck | undefined,
) {
  const verdict = await checkTitle?.({
    title,
    startingCommit,
  });
  if (verdict?.outcome === "rejected")
    throw new InvalidPrTitle(title, verdict.output);
  if (verdict) state.titleCheck = verdict.outcome;
}

// A closed, unmerged pull request of an earlier run, which a new one replaces; a saved pull request of this run
// that was closed is not an earlier run's and keeps refusing.
function isSuperseded(
  pullRequest: PullRequest | null | undefined,
  saved: PullRequest | null | undefined,
) {
  return pullRequest?.state === "closed" && !saved;
}

// A report-only recovery posts on a pull request that still is the open draft the run published.
function assertMatchesSavedOutcome(
  pullRequest: PullRequest,
  saved: { commit: string; base: string; draft: PullRequest["draft"] },
) {
  if (
    pullRequest.head !== saved.commit ||
    pullRequest.baseBranch !== saved.base ||
    pullRequest.state !== "open" ||
    pullRequest.crossRepository !== false ||
    pullRequest.draft !== saved.draft
  )
    throw new Error(
      "The published pull request no longer matches the saved outcome; inspect it before retrying",
    );
}

export function publicationBranch(taskId: string) {
  return `factory/${taskId}`;
}

export function reviewedPullRequestBody({
  prBody,
  pullRequest,
  task,
  closes,
  startingCommit,
  commit,
  keepText = false,
}: {
  prBody: string;
  pullRequest: PullRequest | undefined;
  task: PublishTask;
  closes: string | undefined;
  startingCommit: string;
  commit: string;
  // The live text before the footer is kept as it is. A pull request review keeps it unless the factory's own text may
  // be corrected (ADR 0019).
  keepText?: boolean;
}) {
  const existingBody = pullRequest?.body;
  const existing =
    existingBody === undefined ? undefined : splitAtRunMarker(existingBody);
  // A person removed the footer: there is no text of the factory's to update.
  if (keepText && existingBody !== undefined && !existing) return existingBody;
  if (!existing)
    return pullRequestBody({ prBody, task, closes, startingCommit, commit });
  const headLine = /^Head:[ \t]*[^\r\n]*/mu;
  const footer = headLine.test(existing.footer)
    ? existing.footer.replace(headLine, `Head: ${commit}`)
    : `${existing.footer.trimEnd()}\nHead: ${commit}\n`;
  if (keepText) return `${existing.text}${footer}`;
  const { text } = splitSupersededLine(prBody);
  const { line: superseded } = splitSupersededLine(existing.text);
  return `${text.trimEnd()}\n\n${superseded ? `${superseded}\n\n` : ""}${footer.trimStart()}`;
}

// The publisher calls the `onPush` it is given only just before transport, so the `beforePush` check is made there.
function transportCallbacks(
  onPush: (() => Promise<void>) | undefined,
  beforePush: (() => void) | undefined,
) {
  if (!beforePush) return onPush ? { onPush } : {};
  return {
    onPush: async () => {
      beforePush();
      await onPush?.();
    },
  };
}

// See the publication adapter contract in docs/architecture.md.
// Idempotent `onPush` records when a push could have happened: just before transport, or when the
// remote already has the commit or the writer returns successfully.
// `beforePush` runs only when there is a push to make, just before transport and before `onPush`; it throws to stop it.
export async function publishDraftPullRequest({
  publication,
  task,
  state,
  update = false,
  recovery = false,
  reportOnly = false,
  onPush = undefined as (() => Promise<void>) | undefined,
  beforePush,
}: {
  publication: Publication;
  task: PublishTask;
  state: PublishState;
  update?: boolean;
  recovery?: boolean;
  reportOnly?: boolean;
  onPush?: () => Promise<void>;
  beforePush?: (() => void) | undefined;
}) {
  const { git, tracker, base = "main", closes, checkTitle } = publication;
  const prior = state.publication;
  const branch = prior?.branch ?? publicationBranch(task.id);
  const commit = state.currentHead;
  if (!state.startingCommit)
    throw new Error("Publication requires the run's recorded starting commit");

  const independent = {
    ...(state.runRepository ? { runRepository: state.runRepository } : {}),
    ...(recovery ? { recovery } : {}),
  };
  const setupCommands = state.executionConfig?.setupCommands ?? [];
  const changedFiles = await git.changedFiles({
    startingCommit: state.startingCommit,
    commit,
    runRepository: state.runRepository,
  });
  const workflowFiles = workflowPaths(changedFiles.map((file) => file.path));
  if (workflowFiles.length > 0)
    throw new WorkflowFilesNeedHuman(commit, workflowFiles);
  state.publishedChanges = { head: commit, files: changedFiles };
  // Validation re-runs setup with the diff base the run's sandboxes saw (none when it cannot be determined).
  const runDiffBase = diffBaseOfSavedRun(state);
  const remoteSha = await git.remoteBranchSha({ branch, ...independent });
  const marker = runMarker(task.id);
  let recoveredPullRequest;
  // A reserved branch (`branch-reservation.ts`) is still at the starting commit when a first publication failed or was interrupted.
  const reserved = recovery && remoteSha === state.startingCommit;
  if (recovery) {
    if (remoteSha && remoteSha !== commit && !reserved)
      throw new Error(
        "The remote publication branch points to a different commit; inspect the branch before retrying",
      );
    recoveredPullRequest = await tracker.findPullRequest({
      branch,
      marker,
      recovery,
    });
    if (
      recoveredPullRequest &&
      !isSuperseded(recoveredPullRequest, prior?.pullRequest) &&
      (!remoteSha ||
        reserved ||
        recoveredPullRequest.state === "merged" ||
        (recoveredPullRequest.state === "closed" && prior?.pullRequest) ||
        recoveredPullRequest.crossRepository ||
        (recoveredPullRequest.head && recoveredPullRequest.head !== commit) ||
        (recoveredPullRequest.baseBranch &&
          recoveredPullRequest.baseBranch !== base) ||
        (prior?.pullRequest &&
          recoveredPullRequest.number !== prior.pullRequest.number))
    )
      throw new Error(
        "The existing pull request conflicts with saved publication; inspect it before retrying",
      );
    if ((prior?.pullRequest || reportOnly) && !recoveredPullRequest)
      throw new Error(
        "The saved pull request could not be reconciled; inspect it before retrying",
      );
    if (reportOnly && recoveredPullRequest)
      assertMatchesSavedOutcome(recoveredPullRequest, {
        commit,
        base,
        draft: prior!.pullRequest!.draft,
      });
    if (reportOnly) return prior;
  }
  let expectedRemoteSha =
    state.runRepository || reserved ? remoteSha : undefined;
  if (prior) {
    if (remoteSha !== commit && remoteSha !== prior.commit) {
      throw new Error(
        `Remote branch ${branch} moved to ${remoteSha ?? "nothing"} since publication at ${prior.commit}; refusing to overwrite it`,
      );
    }
    expectedRemoteSha = prior.commit;
  } else if (update) {
    if (!remoteSha)
      throw new Error(
        `There is no remote branch ${branch} to update; refusing an unguarded force push`,
      );
    expectedRemoteSha = remoteSha;
  }
  if (remoteSha !== commit) {
    await git.publishBranch({
      branch,
      commit,
      startingCommit: state.startingCommit,
      ...(expectedRemoteSha ? { expectedRemoteSha } : {}),
      ...(recovery || (state.runRepository && !remoteSha)
        ? { requireAbsent: true }
        : {}),
      ...independent,
      ...(state.runRepository ? { setupCommands } : {}),
      ...(state.runRepository && runDiffBase ? { diffBase: runDiffBase } : {}),
      ...transportCallbacks(onPush, beforePush),
    });
  }
  await onPush?.();
  const verified = await git.remoteBranchSha({ branch, ...independent });
  if (verified !== commit)
    throw new Error(
      `Remote branch ${branch} is at ${verified ?? "nothing"} after publishing, expected ${commit}`,
    );
  if (!recovery && prior && prior.commit === commit && prior.pullRequest)
    return prior;

  let pullRequest = recovery
    ? recoveredPullRequest
    : (prior?.pullRequest ??
      (await tracker.findPullRequest({ branch, marker })));
  let supersedes: { number: number }[] = [];
  if (isSuperseded(pullRequest, prior?.pullRequest)) {
    supersedes = pullRequest!.superseded ?? [];
    pullRequest = undefined;
  } else if (
    pullRequest &&
    ["closed", "merged"].includes(pullRequest.state as string)
  ) {
    throw new Error(
      `Pull request #${pullRequest.number} for run ${task.id} is ${pullRequest.state}; not creating a duplicate`,
    );
  }
  if (!pullRequest) {
    // An implemented result always carries both (phase-result.ts), but a saved run is not checked for them on load.
    const { prTitle, prBody } = state;
    if (typeof prTitle !== "string" || typeof prBody !== "string")
      throw new Error(
        "Publication requires the run's pull request title and body",
      );
    await recordTitleCheck(state, prTitle, state.startingCommit, checkTitle);
    // GitHub closes the source issue when this pull request merges into the default branch.
    pullRequest = await tracker.createDraftPullRequest({
      branch,
      base,
      title: prTitle,
      body: withTextHash(
        repairedBody(
          pullRequestBody({
            prBody,
            task,
            closes,
            startingCommit: state.startingCommit,
            commit,
            supersedes,
          }),
          state,
        ),
      ),
    });
  }
  return {
    ...(recovery ? prior : {}),
    branch,
    commit,
    startingCommit: state.startingCommit,
    pullRequest: recovery
      ? { ...prior?.pullRequest, ...pullRequest }
      : pullRequest,
  };
}
