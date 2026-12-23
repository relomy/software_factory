// The `workflow-files-need-human` failure category: publication refuses commits that add, change or delete a path under
// `.github/workflows/`, which the unattended GitHub App cannot write (docs/coordinator/writer-identity.md). Owns the
// category name, the path test, the error publication throws and the report's manual publishing steps.

import { shellQuote } from "./shell-quote.ts";

/** The `failedStage` a run saves when publication refused its workflow-file changes. */
export const WORKFLOW_FILES_NEED_HUMAN = "workflow-files-need-human";

/** The paths among `paths` under `.github/workflows/`, each once, sorted. */
export function workflowPaths(paths: readonly string[]) {
  return [
    ...new Set(paths.filter((path) => path.startsWith(".github/workflows/"))),
  ].sort();
}

/** Publication refused to push `commit` because its commits change the workflow `files`. */
export class WorkflowFilesNeedHuman extends Error {
  readonly commit: string;
  readonly files: readonly string[];

  constructor(commit: string, files: readonly string[]) {
    super(
      `${WORKFLOW_FILES_NEED_HUMAN}: commit ${commit} changes ${files.join(", ")}; the GitHub App cannot write workflow files`,
    );
    this.name = "WorkflowFilesNeedHuman";
    this.commit = commit;
    this.files = files;
  }
}

/** GitHub refused the push of `commit` for a workflow file, though the run's own diff has none: it compares the new branch
 * with the current base, so a base that changed a workflow file since the run began looks like the run's change. */
export class WorkflowPushRefused extends Error {
  readonly commit?: string;

  constructor(message: string, commit?: string) {
    super(message);
    this.name = "WorkflowPushRefused";
    if (commit) this.commit = commit;
  }
}

/**
 * What the run's own commits are compared with. A run that merged the base's tip (`update-from-base.ts`) is compared
 * with that tip by net difference, so the files the base changed are not counted as the run's.
 */
export function ownDiffRange(state: {
  startingCommit?: string;
  baseUpdate?: { baseTip: string };
}): { startingCommit: string; netOnly?: true } {
  return state.baseUpdate
    ? { startingCommit: state.baseUpdate.baseTip, netOnly: true }
    : { startingCommit: state.startingCommit! };
}

/** What the pre-checks refusal reads of the publication writers: the diff's files and the retained commit. */
export interface WorkflowFilesGit {
  changedFiles?: (request: {
    startingCommit: string;
    commit: string;
    runRepository: unknown;
    netOnly?: boolean;
  }) => Promise<readonly { path: string }[]>;
  retainCommit?: (request: {
    runRepository: unknown;
    commit: string;
  }) => Promise<unknown>;
}

/**
 * Throws `WorkflowFilesNeedHuman` when a commit since the run's starting commit changes workflow files, after retaining the
 * head. A run with no publication git writer or no recorded starting commit is not checked; publication checks again.
 */
export async function refuseWorkflowFiles({
  publication,
  state,
}: {
  publication?: { git?: WorkflowFilesGit } | undefined;
  state: {
    startingCommit?: string;
    baseUpdate?: { baseTip: string };
    currentHead: string;
    runRepository?: unknown;
  };
}) {
  // Only a run that will publish has publication writers.
  const git = publication?.git;
  if (!git?.changedFiles || !state.startingCommit) return;
  const files = workflowPaths(
    (
      await git.changedFiles({
        ...ownDiffRange(state),
        commit: state.currentHead,
        runRepository: state.runRepository,
      })
    ).map((file) => file.path),
  );
  if (files.length === 0) return;
  // The report's manual steps fetch this ref, which publication would otherwise create only once it starts.
  if (state.runRepository && git.retainCommit)
    await git.retainCommit({
      runRepository: state.runRepository,
      commit: state.currentHead,
    });
  throw new WorkflowFilesNeedHuman(state.currentHead, files);
}

/** The fields of the ended run the report's paragraph reads. */
export interface RefusedRun {
  currentHead?: string;
  runRepository?: { repositoryPath?: string };
  publication?: { branch?: string | null } | null;
  events?: { type?: string; base?: string }[];
  checkAttempts?: { head?: string; result?: string; attribution?: unknown }[];
}

/** The report's paragraph for a refused run: what stopped, where the commit is, and the operator's publishing steps. */
export function workflowFilesNeedHumanLines(state: RefusedRun) {
  const commit = state.currentHead ?? "unknown";
  const repository = state.runRepository?.repositoryPath;
  const base =
    state.events?.findLast((event) => event?.type === "publication-started")
      ?.base ?? "main";
  const ref = `refs/factory/publication/${commit}`;
  const branch = `factory/workflow-${commit.slice(0, 12)}`;
  const checksPassed = state.checkAttempts?.some(
    (attempt) => attempt.head === commit && attempt.result === "passed",
  );
  const lines = [
    `The run's ${checksPassed ? "checks passed" : "checks did not run on this commit"}, and publication of commit ${commit} stopped before pushing: a commit in its history changes a file under .github/workflows/, which the GitHub App cannot write.`,
  ];
  if (state.publication?.branch)
    lines.push(
      `The previously published branch ${state.publication.branch} was not updated.`,
    );
  lines.push(
    repository
      ? `The commit is retained at \`${ref}\` in the run repository \`${repository}\`. To publish it under your own GitHub identity, run these in your own checkout of the target repository, where \`origin\` is its GitHub remote:`
      : "The run recorded no run repository, so the commit is only in the original checkout the run worked in. To publish it under your own GitHub identity, run these in that checkout, where `origin` is its GitHub remote:",
    "",
    "```sh",
    ...(repository
      ? [
          `git fetch ${shellQuote(repository)} ${shellQuote(`${ref}:refs/heads/${branch}`)}`,
          `git push origin ${shellQuote(`refs/heads/${branch}:refs/heads/${branch}`)}`,
        ]
      : [`git push origin ${shellQuote(`${commit}:refs/heads/${branch}`)}`]),
    `gh pr create --head ${shellQuote(branch)} --base ${shellQuote(base)} --fill`,
    "```",
  );
  return lines;
}
