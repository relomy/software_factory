// What a review replay reads from GitHub: the pull request, and nothing else of the tracker. A replay has no writers, so
// the reader is built from the tracker's read method alone; a write method cannot be reached through it.

/** The tracker methods a replay may call. Every other method of the gh tracker is a write or is not needed. */
export const PULL_REQUEST_TRACKER_METHODS = [
  "getPullRequest",
  "getPullRequestBodyAsOfHead",
] as const;

type ReaderMethod = (typeof PULL_REQUEST_TRACKER_METHODS)[number];

/** The read-only view of a tracker that a replay's admission holds. */
export type PullRequestReader<Tracker extends Record<ReaderMethod, unknown>> =
  Pick<Tracker, ReaderMethod>;

export function pullRequestReader<
  Tracker extends Record<ReaderMethod, unknown>,
>(tracker: Tracker): PullRequestReader<Tracker> {
  return {
    getPullRequest: tracker.getPullRequest,
    getPullRequestBodyAsOfHead: tracker.getPullRequestBodyAsOfHead,
  };
}
