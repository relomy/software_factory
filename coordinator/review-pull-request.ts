// The pull request as a review prompt shows it, and the closing reference of the run's publication. Split from
// `phase-execution.ts`, which runs the phases.
import { pullRequestBody } from "./publication.ts";
import type { SavedRun } from "./saved-run-resume.ts";

// `closes` is on the production publication but not on the narrower writer types `runTask` carries, which
// review-publication.ts owns; the read stays an unknown narrowing until those types name it.
export function closesOf(publication: unknown) {
  const closes = (publication as { closes?: unknown } | undefined)?.closes;
  return typeof closes === "string" ? closes : undefined;
}

// The pull request as the review prompt shows it. A draft pull request fresh from `createDraftPullRequest` carries
// no title or body, so the implementation's own text is rendered with the footer publication wrote. A pull request
// that already has a body (`--review-pr`) is shown as read. When the text cannot be rebuilt the bare pull request is
// returned and the run records why, so the empty prompt fields are not silent.
export function reviewPullRequest(
  state: SavedRun,
  task: { id: string },
  closes: string | undefined,
) {
  const pullRequest = state.publication?.pullRequest ?? undefined;
  if (!pullRequest || pullRequest.body !== undefined) return pullRequest;
  const { prTitle, prBody, startingCommit } = state;
  const commit = state.publication?.commit;
  const missing = [
    typeof prTitle === "string" ? "" : "prTitle",
    typeof prBody === "string" ? "" : "prBody",
    startingCommit ? "" : "startingCommit",
    commit ? "" : "publication.commit",
  ].filter(Boolean);
  if (
    typeof prTitle !== "string" ||
    typeof prBody !== "string" ||
    !startingCommit ||
    !commit
  ) {
    state.events.push({
      type: "review-pull-request-text-unavailable",
      missing,
      at: new Date().toISOString(),
    });
    return pullRequest;
  }
  return {
    ...pullRequest,
    title: prTitle,
    body: pullRequestBody({ prBody, task, closes, startingCommit, commit }),
  };
}
