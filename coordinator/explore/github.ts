// The Explore GitHub adapter: paged reads, issue text as stdin, the writer identity and its one retry, and
// linked-reference reads. Private to `coordinator/explore.ts`, which re-exports `createExploreGithub`;
// `validateExploreTarget` is exported for the sibling modules only.
import { createGhTracker } from "../gh.ts";
import {
  appLoginOf,
  assertTrustedRequestAuthor,
  keepTrusted,
  reportDropped,
  restAuthor,
} from "../trusted-text.ts";
import type { ActiveWriterSession } from "../writer-session.ts";

interface GhCallOptions {
  operation?: string;
  env?: Record<string, string>;
  input?: string;
  signal?: AbortSignal;
}

interface ExploreIssue {
  comments: number;
  user?: { login?: string | null } | null;
  author_association?: string | null;
  pull_request?: unknown;
  number?: unknown;
  body?: unknown;
  title?: unknown;
}

interface LinkedComment {
  body?: unknown;
  user?: { login?: string | null } | null;
  author_association?: string | null;
}

interface LinkedIssue extends ExploreIssue {
  comments: number;
}

interface LinkedDocument {
  encoding?: unknown;
  content?: unknown;
  size?: unknown;
  sha?: unknown;
}

export function validateExploreTarget(
  issue: ExploreIssue | null | undefined,
  number: number
) {
  if (
    !issue ||
    issue.pull_request ||
    issue.number !== number ||
    (issue.body !== null && typeof issue.body !== "string") ||
    typeof issue.title !== "string"
  )
    throw new Error(
      "Explore target must be an existing issue with readable content"
    );
}

export async function createExploreGithub({
  repo,
  session,
  signal,
}: {
  repo: string;
  session: ActiveWriterSession;
  signal?: AbortSignal;
}) {
  // A caller-supplied signal (a label synchronization's own budget) wins over the investigation's.
  const boundedGh = (args: string[], options?: GhCallOptions) =>
    session.gh(args, { ...options, signal: options?.signal ?? signal });
  const tracker = createGhTracker({
    repo,
    gh: boundedGh,
    secrets: session.secrets,
  });
  let identity = await session.identity();
  // A transient lookup failure must not leave a successfully posted report
  // unattributed. Resolve before rendering so saved and posted bodies agree.
  if (!identity.login) {
    signal?.throwIfAborted();
    identity = await session.identity();
  }
  if (!identity.login)
    throw new Error("Explore requires an attributable writer identity");
  const trust = { appLogin: appLoginOf(identity) };
  return {
    identity,
    getIssue: (issue: number) =>
      boundedGh(["api", `repos/${repo}/issues/${issue}`], {
        operation: "explore issue read",
      }).then(JSON.parse as (text: string) => ExploreIssue),
    listComments: tracker.listComments,
    lockConversation: tracker.lockConversation,
    async getReference(url: string) {
      const match =
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues\/(\d+)|blob\/([^/]+)\/(.+))$/u.exec(
          url
        );
      if (!match) throw new Error("Unsupported linked reference");
      const [, target, number, ref, path] = match;
      const read = <T>(endpoint: string) =>
        boundedGh(["api", endpoint], {
          operation: "explore reference read",
        }).then(JSON.parse as (text: string) => T);
      if (number) {
        const issue = await read<LinkedIssue>(
          `repos/${target}/issues/${number}`
        );
        if (
          issue.pull_request ||
          typeof issue.title !== "string" ||
          (issue.body !== null && typeof issue.body !== "string")
        )
          throw new Error("Unreadable linked issue");
        const everyComment = (await createGhTracker({
          repo: target,
          gh: boundedGh,
          secrets: session.secrets,
        }).listComments(Number(number))) as LinkedComment[];
        if (
          !Array.isArray(everyComment) ||
          everyComment.some((comment) => typeof comment.body !== "string") ||
          (Number.isInteger(issue.comments) &&
            everyComment.length < issue.comments)
        )
          throw new Error("Incomplete linked discussion");
        // Only trusted authors' text reaches the model: a linked issue written by anyone else is not read, and the
        // comments of anyone else are dropped.
        const source = `linked issue #${number}`;
        assertTrustedRequestAuthor(source, restAuthor(issue), trust);
        const { kept: comments, dropped } = keepTrusted(
          everyComment,
          restAuthor,
          trust
        );
        reportDropped(source, dropped);
        return { issue, comments };
      }
      const doc = await read<LinkedDocument>(
        `repos/${target}/contents/${path}?ref=${encodeURIComponent(decodeURIComponent(ref!))}`
      );
      if (doc.encoding !== "base64" || typeof doc.content !== "string")
        throw new Error("Unreadable linked document");
      const data = Buffer.from(doc.content, "base64");
      if (
        data.includes(0) ||
        (Number.isInteger(doc.size) && data.length !== doc.size)
      )
        throw new Error("Incomplete or binary linked document");
      return {
        content: new TextDecoder("utf-8", { fatal: true }).decode(data),
        revision: doc.sha,
      };
    },
    createComment: tracker.createComment,
    // Issue activity labels: the same writer credential, never created or deleted beyond the one named label.
    readIssueLabels: tracker.readIssueLabels,
    addIssueLabel: tracker.addIssueLabel,
    removeIssueLabel: tracker.removeIssueLabel,
  };
}
