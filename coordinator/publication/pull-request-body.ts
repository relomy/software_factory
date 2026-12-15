// The text a run writes into its draft pull request's body: the run marker the factory finds it by, the footer with
// the closing reference, the starting commit and the head. Private to the publication module: imported by
// `coordinator/publication.ts` and `coordinator/publication/pull-request.ts`.

import { repairIssueReferences } from "../issue-references.ts";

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
  supersedes = [],
}: {
  prBody: string;
  task: PublishTask;
  closes: string | undefined;
  startingCommit: string;
  commit: string;
  supersedes?: { number: number }[];
}) {
  const marker = runMarker(task.id);
  const closesLine = closes ? `Closes ${closes}\n` : "";
  const supersedesLine = supersedes.length
    ? `${supersedes.map(({ number }) => `Refs #${number} (superseded, closed unmerged).`).join(" ")}\n\n`
    : "";
  return `${prBody.trimEnd()}\n\n${supersedesLine}${marker}\n${closesLine}Starting commit: ${startingCommit}\nHead: ${commit}\n`;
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

// The body to publish: `body` with what the issue-reference rule rejects repaired (`coordinator/issue-references.ts`).
// A repair never fails the run; each is recorded as a warning on `state` for the run report and summary, and a repair
// recorded by an earlier pass over the same text is not recorded twice.
export function repairedBody(
  body: string,
  state: { prBodyRepairs?: string[] },
) {
  const { body: repaired, repairs } = repairIssueReferences(body);
  for (const { original, repaired: replacement } of repairs) {
    const warning = `Repaired the pull request body's issue reference: "${original}" became "${replacement}".`;
    state.prBodyRepairs ??= [];
    if (!state.prBodyRepairs.includes(warning))
      state.prBodyRepairs.push(warning);
  }
  return repaired;
}
