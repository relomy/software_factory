// The gh tracker's discussion reader: the human discussion the reviewer reads, from the issue and, once it exists,
// its pull request, without the factory's own marked comments and only from trusted authors (`trusted-text.ts`); what
// is dropped is reported by author. Private to `coordinator/gh.ts`.
import {
  keepTrusted,
  reportDropped,
  restAuthor,
  type TrustPolicy,
} from "../trusted-text.ts";
import type { GhJson } from "./pull-requests.ts";

const FACTORY_MARKER = "<!-- software-factory-";

/** `gh api --paginate --slurp` of a list endpoint: every page's entries, unvalidated; `T` is one entry's shape. */
export type GhPages = <T>(path: string) => Promise<T[]>;

/** An issue, comment or review, as far as the discussion reads it (unvalidated JSON). */
interface GhDiscussionEntry {
  body?: string | null;
  user?: { login?: string } | null;
  author_association?: string | null;
  path?: string;
  state?: string;
}

/** What the reader is built over: the tracker's repository and its JSON reads. */
interface DiscussionDependencies {
  repo: string;
  json: GhJson;
  pages: GhPages;
  /** Who is trusted besides owners and collaborators: the run's own App identity. */
  trust: TrustPolicy;
}

/** The issue and the pull request whose discussion is read; either may be absent. */
export interface DiscussionRequest {
  issue?: number | null;
  pullRequest?: { number?: number } | null;
}

type Visible = GhDiscussionEntry & { body: string };

export function createDiscussionReader({
  repo,
  json,
  pages,
  trust,
}: DiscussionDependencies) {
  const who = (entry: GhDiscussionEntry) => entry.user?.login ?? "unknown";
  const visible = (entry: GhDiscussionEntry): entry is Visible =>
    typeof entry.body === "string" &&
    entry.body.trim() !== "" &&
    !entry.body.includes(FACTORY_MARKER);
  // The entries of trusted authors that carry text; the rest of one source are dropped and reported together, by
  // author and never by content.
  const trusted = (source: string, entries: GhDiscussionEntry[]) => {
    const { kept, dropped } = keepTrusted(entries, restAuthor, trust);
    reportDropped(source, dropped);
    return kept.filter(visible);
  };
  // Human discussion for the reviewer: the issue and, once it exists, its pull request.
  async function readDiscussion({ issue, pullRequest }: DiscussionRequest) {
    const lines: string[] = [];
    if (issue !== undefined && issue !== null) {
      const body = await json<GhDiscussionEntry | null>([
        "api",
        `repos/${repo}/issues/${issue}`,
      ]);
      const comments = await pages<GhDiscussionEntry>(
        `repos/${repo}/issues/${issue}/comments`
      );
      const kept = trusted(`issue #${issue}`, [
        ...(body ? [body] : []),
        ...comments,
      ]);
      for (const entry of kept)
        lines.push(
          entry === body
            ? `issue #${issue} (${who(entry)}): ${entry.body.trim()}`
            : `issue #${issue} comment (${who(entry)}): ${entry.body.trim()}`
        );
    }
    if (pullRequest?.number !== undefined) {
      const n = pullRequest.number;
      const conversation = await pages<GhDiscussionEntry>(
        `repos/${repo}/issues/${n}/comments`
      );
      const inline = await pages<GhDiscussionEntry>(
        `repos/${repo}/pulls/${n}/comments`
      );
      const reviews = await pages<GhDiscussionEntry>(
        `repos/${repo}/pulls/${n}/reviews`
      );
      const kept = new Set(
        trusted(`pull request #${n}`, [...conversation, ...inline, ...reviews])
      );
      for (const comment of conversation)
        if (kept.has(comment as Visible))
          lines.push(
            `pull request #${n} comment (${who(comment)}): ${comment.body!.trim()}`
          );
      for (const comment of inline)
        if (kept.has(comment as Visible))
          lines.push(
            `pull request #${n} inline comment (${who(comment)})${comment.path ? ` on ${comment.path}` : ""}: ${comment.body!.trim()}`
          );
      for (const review of reviews)
        if (kept.has(review as Visible))
          lines.push(
            `pull request #${n} review ${review.state} (${who(review)}): ${review.body!.trim()}`
          );
    }
    return lines;
  }
  return { readDiscussion };
}
