// The `workflow-files-need-human` failure category: publication refuses commits that add, change or delete a path under
// `.github/workflows/`, which the unattended GitHub App cannot write (docs/coordinator/writer-identity.md). Owns the
// category name, the path test, the error publication throws and the report's manual publishing steps.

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
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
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
          `git fetch ${quote(repository)} ${quote(`${ref}:refs/heads/${branch}`)}`,
          `git push origin ${quote(`refs/heads/${branch}:refs/heads/${branch}`)}`,
        ]
      : [`git push origin ${quote(`${commit}:refs/heads/${branch}`)}`]),
    `gh pr create --head ${quote(branch)} --base ${quote(base)} --fill`,
    "```",
  );
  return lines;
}
