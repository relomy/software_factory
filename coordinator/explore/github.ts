// The Explore GitHub adapter: paged reads, issue text as stdin, the writer identity and its one retry, and
// linked-reference reads. Private to `coordinator/explore.ts`, which re-exports `createExploreGithub`;
// `validateExploreTarget` is exported for the sibling modules only.
import { credentialToken, WRITER_TOKEN_ENV } from "../writer-session.ts";
import {
  createGhRunner,
  createGhTracker,
  resolveWriterIdentity,
} from "../gh.ts";
import type { normalizeCreatedTracker } from "../activity.ts";

interface GhCallOptions {
  operation?: string;
  env?: Record<string, string>;
  input?: string;
  signal?: AbortSignal;
}

type TrackerOptions = Parameters<typeof createGhTracker>[0];
type IdentityOptions = Parameters<typeof resolveWriterIdentity>[0];
// The activity seam's `WriterIdentity` (`{ mode, login }`), reached through `activity.ts`, which is at its line limit
// and does not re-export the type.
type WriterIdentity = NonNullable<
  NonNullable<Parameters<typeof normalizeCreatedTracker>[0]>["identity"]
>;

type Gh = (args: string[], options?: GhCallOptions) => Promise<string>;

interface ExploreIssue {
  comments: number;
  pull_request?: unknown;
  number?: unknown;
  body?: unknown;
  title?: unknown;
}

interface LinkedComment {
  body?: unknown;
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
  env = process.env,
  gh = createGhRunner(),
  signal,
  strictIdentity = false,
  identity: established,
}: {
  repo: string;
  env?: Record<string, string | undefined>;
  gh?: Gh;
  signal?: AbortSignal;
  strictIdentity?: boolean;
  /** An identity the writer source established itself (the GitHub App's `<slug>[bot]`); no login lookup. */
  identity?: WriterIdentity;
}) {
  const credential = credentialToken(env[WRITER_TOKEN_ENV]);
  // A caller-supplied signal (a label synchronization's own budget) wins over the investigation's.
  const boundedGh = (args: string[], options?: GhCallOptions) =>
    gh(args, { ...options, signal: options?.signal ?? signal });
  const tracker = createGhTracker({
    repo,
    credential,
    gh: boundedGh,
  } as TrackerOptions);
  let identity = await resolveWriterIdentity({
    credential,
    gh: boundedGh,
    strictIdentity,
    // Built from typed fields, so the cast (for the untyped `credential`) passes only the saved `{mode, login}`.
    identity: established && {
      mode: established.mode,
      login: established.login ?? null,
    },
  } as IdentityOptions);
  // A transient lookup failure must not leave a successfully posted report
  // unattributed. Resolve before rendering so saved and posted bodies agree.
  if (!identity.login && !strictIdentity) {
    signal?.throwIfAborted();
    identity = await resolveWriterIdentity({
      credential,
      gh: boundedGh,
      strictIdentity,
    } as IdentityOptions);
  }
  if (!identity.login)
    throw new Error("Explore requires an attributable writer identity");
  return {
    identity,
    getIssue: (issue: number) =>
      boundedGh(["api", `repos/${repo}/issues/${issue}`], {
        operation: "explore issue read",
        ...(credential ? { env: { GH_TOKEN: credential } } : {}),
      }).then(JSON.parse as (text: string) => ExploreIssue),
    listComments: tracker.listComments,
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
          ...(credential ? { env: { GH_TOKEN: credential } } : {}),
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
        const comments = (await createGhTracker({
          repo: target,
          credential,
          gh: boundedGh,
        } as TrackerOptions).listComments(Number(number))) as LinkedComment[];
        if (
          !Array.isArray(comments) ||
          comments.some((comment) => typeof comment.body !== "string") ||
          (Number.isInteger(issue.comments) && comments.length < issue.comments)
        )
          throw new Error("Incomplete linked discussion");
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
