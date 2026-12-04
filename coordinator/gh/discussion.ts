// The gh tracker's discussion reader: the human discussion the reviewer reads, from the issue and, once it exists,
// its pull request, without the factory's own marked comments. Private to `coordinator/gh.ts`.
import type { GhJson } from "./pull-requests.ts";

const FACTORY_MARKER = "<!-- software-factory-";

/** `gh api --paginate --slurp` of a list endpoint: every page's entries, unvalidated; `T` is one entry's shape. */
export type GhPages = <T>(path: string) => Promise<T[]>;

/** An issue, comment or review, as far as the discussion reads it (unvalidated JSON). */
interface GhDiscussionEntry {
  body?: string | null;
  user?: { login?: string } | null;
  path?: string;
  state?: string;
}

/** What the reader is built over: the tracker's repository and its JSON reads. */
interface DiscussionDependencies {
  repo: string;
  json: GhJson;
  pages: GhPages;
}

/** The issue and the pull request whose discussion is read; either may be absent. */
export interface DiscussionRequest {
  issue?: number | null;
  pullRequest?: { number?: number } | null;
}

export function createDiscussionReader({
  repo,
  json,
  pages,
}: DiscussionDependencies) {
  const who = (entry: GhDiscussionEntry) => entry.user?.login ?? "unknown";
  const visible = (
    entry: GhDiscussionEntry
  ): entry is GhDiscussionEntry & { body: string } =>
    typeof entry.body === "string" &&
    entry.body.trim() !== "" &&
    !entry.body.includes(FACTORY_MARKER);
  // Human discussion for the reviewer: the issue and, once it exists, its pull request.
  async function readDiscussion({ issue, pullRequest }: DiscussionRequest) {
    const lines: string[] = [];
    if (issue !== undefined && issue !== null) {
      const body = await json<GhDiscussionEntry | null>([
        "api",
        `repos/${repo}/issues/${issue}`,
      ]);
      if (body && visible(body))
        lines.push(`issue #${issue} (${who(body)}): ${body.body.trim()}`);
      for (const comment of await pages<GhDiscussionEntry>(
        `repos/${repo}/issues/${issue}/comments`
      )) {
        if (visible(comment))
          lines.push(
            `issue #${issue} comment (${who(comment)}): ${comment.body.trim()}`
          );
      }
    }
    if (pullRequest?.number !== undefined) {
      const n = pullRequest.number;
      for (const comment of await pages<GhDiscussionEntry>(
        `repos/${repo}/issues/${n}/comments`
      )) {
        if (visible(comment))
          lines.push(
            `pull request #${n} comment (${who(comment)}): ${comment.body.trim()}`
          );
      }
      for (const comment of await pages<GhDiscussionEntry>(
        `repos/${repo}/pulls/${n}/comments`
      )) {
        if (visible(comment))
          lines.push(
            `pull request #${n} inline comment (${who(comment)})${comment.path ? ` on ${comment.path}` : ""}: ${comment.body.trim()}`
          );
      }
      for (const review of await pages<GhDiscussionEntry>(
        `repos/${repo}/pulls/${n}/reviews`
      )) {
        if (visible(review))
          lines.push(
            `pull request #${n} review ${review.state} (${who(review)}): ${review.body.trim()}`
          );
      }
    }
    return lines;
  }
  return { readDiscussion };
}
