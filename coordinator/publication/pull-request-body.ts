// The text a run writes into its draft pull request's body: the run marker the factory finds it by, the footer with
// the closing reference, the starting commit and the head. Private to the publication module: imported by
// `coordinator/publication.ts` and `coordinator/publication/pull-request.ts`.

export interface PublishTask {
  id: string;
}

export function runMarker(taskId: string) {
  return `<!-- software-factory-run:${taskId} -->`;
}

export function pullRequestBody({
  prBody,
  task,
  closes,
  startingCommit,
  commit,
}: {
  prBody: string;
  task: PublishTask;
  closes: string | undefined;
  startingCommit: string;
  commit: string;
}) {
  const marker = runMarker(task.id);
  const closesLine = closes ? `Closes ${closes}\n` : "";
  return `${prBody.trimEnd()}\n\n${marker}\n${closesLine}Starting commit: ${startingCommit}\nHead: ${commit}\n`;
}

// Use a qualified closing reference when the issue lives in another repository.
export function closingReference({
  issue,
  issueRepo,
  repo,
}: {
  issue: number | string;
  issueRepo?: string;
  repo?: string;
}) {
  return issueRepo && issueRepo !== repo
    ? `${issueRepo}#${issue}`
    : `#${issue}`;
}
