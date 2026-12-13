// Resolving an existing factory pull request for a review run. Private to `coordinator/publication.ts`, which
// re-exports it.
import {
  assertTrustedRequestAuthor,
  type TextAuthor,
  type TrustPolicy,
} from "../trusted-text.ts";

interface FactoryPullRequest {
  number: number;
  url: string;
  draft: boolean;
  state: string;
  title: string;
  body: string;
  branch: string;
  head: string;
  baseBranch: string;
  crossRepository: boolean;
  /** Whether the conversation is locked: GitHub then refuses the App's review comment (HTTP 403). */
  locked?: boolean;
  /** Who wrote the pull request, and GitHub's association with the repository; absent means untrusted. */
  author?: TextAuthor;
}

// Resolves an existing factory pull request for a PR-head run: it must be open, carry a factory run
// marker, and live on a factory branch, and be written by a trusted author: its title and body reach the model. Returns
// the facts the run records, with the head read now.
//   tracker.getPullRequest({ number }) -> { number, url, draft, state, branch, head, baseBranch, crossRepository, body }
export async function resolveFactoryPullRequest({
  tracker,
  number,
  trust,
}: {
  trust: TrustPolicy;
  tracker: {
    getPullRequest: (request: {
      number: number;
    }) => Promise<FactoryPullRequest>;
  };
  number: number;
}) {
  const pr = await tracker.getPullRequest({ number });
  if (pr.state !== "open")
    throw new Error(
      `Pull request #${number} is ${pr.state}; only an open pull request can be reviewed`
    );
  if (pr.crossRepository !== false)
    throw new Error(
      `Pull request #${number} head is in a different repository or its repository could not be confirmed; only same-repository pull requests can be reviewed`
    );
  // Factory runs locked their pull requests before #1002; such a lock stays until someone removes it.
  if (pr.locked)
    throw new Error(
      `Pull request #${number}'s conversation is locked; GitHub refuses the review comment on a locked pull request (HTTP 403), so no review is run. Unlock it, then request the review again`
    );
  assertTrustedRequestAuthor(`pull request #${number}`, pr.author ?? {}, trust);
  return {
    number: pr.number,
    url: pr.url,
    draft: pr.draft,
    title: pr.title,
    body: pr.body,
    branch: pr.branch,
    head: pr.head,
    baseBranch: pr.baseBranch,
    crossRepository: pr.crossRepository,
  };
}
