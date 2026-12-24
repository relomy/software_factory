// The Explore GitHub adapter: paged reads, issue text as stdin, the writer identity and its one retry, and
// linked-reference reads. Private to `coordinator/explore.ts`, which re-exports `createExploreGithub`;
// `validateExploreTarget` is exported for the sibling modules only.
import { createGhTracker } from "../gh.ts";
import {
  parseIssueUrl,
  STATE_REASONS,
  UnreadableReferenceError,
  type ReferenceState,
} from "../explore-reference.ts";
import {
  assertTrustedRequestAuthor,
  readTrusted,
  restAuthor,
  trustPolicyOf,
  type RestEntry,
} from "../trusted-text.ts";
import type { ActiveWriterSession } from "../writer-session.ts";

interface GhCallOptions {
  operation?: string;
  env?: Record<string, string>;
  input?: string;
  signal?: AbortSignal;
}

interface ExploreIssue extends RestEntry {
  comments: number;
  pull_request?: unknown;
  number?: unknown;
  body?: unknown;
  title?: unknown;
  state?: unknown;
}

interface LinkedState {
  state?: unknown;
  state_reason?: unknown;
  closed_at?: unknown;
  pull_request?: unknown;
}

// The shapes read here follow GitHub's documented REST responses: "Get an issue" (`state_reason`, `labels`,
// `created_at`, `user.login`; a label is a string or an object with a `name`) at
// https://docs.github.com/en/rest/issues/issues#get-an-issue, and "List issue comments" (`body`, `created_at`,
// `user.login`) at https://docs.github.com/en/rest/issues/comments#list-issue-comments.
interface LinkedComment extends RestEntry {
  body?: unknown;
  created_at?: unknown;
}

interface LinkedIssue extends ExploreIssue {
  comments: number;
  state_reason?: unknown;
  labels?: unknown;
  created_at?: unknown;
}

function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  return labels.flatMap((label: unknown) => {
    const name =
      typeof label === "string"
        ? label
        : (label as { name?: unknown } | null)?.name;
    return typeof name === "string" ? [name] : [];
  });
}

/** The fields the investigator uses; the rest of the REST payload is metadata and is neither measured nor sent. */
function reduceLinkedIssue(
  issue: LinkedIssue,
  comments: readonly LinkedComment[],
) {
  return {
    issue: {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      stateReason: issue.state_reason ?? null,
      labels: labelNames(issue.labels),
      author: issue.user?.login ?? null,
      createdAt: issue.created_at ?? null,
      body: issue.body,
    },
    comments: comments.map((comment) => ({
      author: comment.user?.login ?? null,
      createdAt: comment.created_at ?? null,
      body: comment.body,
    })),
  };
}

interface LinkedDocument {
  encoding?: unknown;
  content?: unknown;
  size?: unknown;
  sha?: unknown;
}

export function validateExploreTarget(
  issue: ExploreIssue | null | undefined,
  number: number,
) {
  if (
    !issue ||
    issue.pull_request ||
    issue.number !== number ||
    (issue.body !== null && typeof issue.body !== "string") ||
    typeof issue.title !== "string"
  )
    throw new Error(
      "Explore target must be an existing issue with readable content",
    );
}

export async function createExploreGithub({
  repo,
  activityIssue,
  session,
  signal,
}: {
  repo: string;
  activityIssue?: number;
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
  const activityGh =
    activityIssue === undefined
      ? undefined
      : session.activityGh?.({ repo, issue: activityIssue });
  const activityTracker = activityGh
    ? createGhTracker({ repo, gh: activityGh, secrets: session.secrets })
    : tracker;
  let identity = await session.identity();
  // A transient lookup failure must not leave a successfully posted report
  // unattributed. Resolve before rendering so saved and posted bodies agree.
  if (!identity.login) {
    signal?.throwIfAborted();
    identity = await session.identity();
  }
  if (!identity.login)
    throw new Error("Explore requires an attributable writer identity");
  const trust = trustPolicyOf(identity);
  const read = <T>(endpoint: string) =>
    boundedGh(["api", endpoint], { operation: "explore reference read" }).then(
      JSON.parse as (text: string) => T,
    );
  const readIssue = <T>({
    target,
    number,
  }: {
    target: string;
    number: number;
  }) => read<T>(`repos/${target}/issues/${number}`);
  return {
    identity,
    getIssue: (issue: number) =>
      boundedGh(["api", `repos/${repo}/issues/${issue}`], {
        operation: "explore issue read",
      }).then(JSON.parse as (text: string) => ExploreIssue),
    listComments: tracker.listComments,
    lockConversation: tracker.lockConversation,
    async getReferenceState(url: string): Promise<ReferenceState> {
      const parsed = parseIssueUrl(url);
      if (!parsed)
        throw new UnreadableReferenceError("Unsupported linked reference");
      const issue = await readIssue<LinkedState>(parsed);
      const state =
        issue.state === "open" || issue.state === "closed"
          ? issue.state
          : undefined;
      if (!state) throw new UnreadableReferenceError("Unreadable linked state");
      const kind = issue.pull_request ? "pr" : "issue";
      const pr = issue.pull_request as { merged_at?: unknown } | undefined;
      const date = (value: unknown) =>
        typeof value === "string" && /^\d{4}-\d\d-\d\d/u.test(value)
          ? value.slice(0, 10)
          : undefined;
      const merged = kind === "pr" ? Boolean(date(pr?.merged_at)) : undefined;
      const stateReason = STATE_REASONS.find(
        (reason) => reason === issue.state_reason,
      );
      const closedAt =
        state === "closed"
          ? date(merged ? pr?.merged_at : issue.closed_at)
          : undefined;
      return {
        number: parsed.number,
        kind,
        state,
        ...(stateReason ? { stateReason } : {}),
        ...(merged === undefined ? {} : { merged }),
        ...(closedAt ? { closedAt } : {}),
      };
    },
    async getReference(url: string) {
      const parsed = parseIssueUrl(url);
      const blob = parsed
        ? undefined
        : /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/blob\/([^/]+)\/(.+)$/u.exec(
            url,
          );
      if (!parsed && !blob) throw new Error("Unsupported linked reference");
      if (parsed) {
        const { target, number } = parsed;
        const issue = await readIssue<LinkedIssue>(parsed);
        if (
          issue.pull_request ||
          typeof issue.title !== "string" ||
          (issue.body !== null && typeof issue.body !== "string")
        )
          throw new Error("Unreadable linked issue");
        // Only trusted authors' text reaches the model: a linked issue written by anyone else is not read (checked
        // before its comments are fetched), and the comments of anyone else are dropped.
        const source = `linked issue #${number}`;
        assertTrustedRequestAuthor(source, restAuthor(issue), trust);
        const everyComment = (await createGhTracker({
          repo: target,
          gh: boundedGh,
          secrets: session.secrets,
        }).listComments(number)) as LinkedComment[];
        if (
          !Array.isArray(everyComment) ||
          everyComment.some((comment) => typeof comment.body !== "string") ||
          (Number.isInteger(issue.comments) &&
            everyComment.length < issue.comments)
        )
          throw new Error("Incomplete linked discussion");
        const comments = readTrusted(source, everyComment, trust);
        return reduceLinkedIssue(issue, comments);
      }
      const [, target, ref, path] = blob!;
      const doc = await read<LinkedDocument>(
        `repos/${target}/contents/${path}?ref=${encodeURIComponent(decodeURIComponent(ref!))}`,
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
    createIssue: tracker.createIssue,
    listIssuesCreatedBy: tracker.listIssuesCreatedBy,
    closeIssue: tracker.closeIssue,
    // Issue activity labels: the same writer credential, never created or deleted beyond the one named label.
    readIssueLabels: activityTracker.readIssueLabels,
    addIssueLabel: activityTracker.addIssueLabel,
    removeIssueLabel: activityTracker.removeIssueLabel,
  };
}
