// The gh tracker's pull requests: find one by its marker, read, create as a draft, edit its body, post its review
// comment once, and mark it ready. Private to `coordinator/gh.ts`.
import { findByMarker } from "../markers.ts";
import { bodyAsOfHead, type BodyEdit } from "../pull-request-body-history.ts";
import {
  restAuthor,
  type RestEntry,
  type TrustPolicy,
} from "../trusted-text.ts";
import { INLINE_REVIEW_OPERATIONS } from "../writer-failure.ts";
import type { GhCall } from "./issue-labels.ts";
import { diffLinesOf, type GhPullRequestFile } from "./pull-request-diff.ts";

/** `gh` with JSON output: resolves with the parsed stdout, unvalidated; `T` is the shape the caller reads. */
export type GhJson = <T>(args: string[], operation?: string) => Promise<T>;

/** An issue or pull request comment, as far as it is read here (unvalidated JSON). */
interface GhComment {
  id: number;
  body?: string | null;
}

/** What the pull request operations are built over: the tracker's repository, its gh calls and comments. */
interface PullRequestDependencies {
  repo: string;
  call: GhCall;
  json: GhJson;
  listComments: (issue: number) => Promise<GhComment[]>;
  postComment: (issue: number, body: string) => Promise<{ id: number | null }>;
  /** Every page of a list endpoint. */
  pages: <T>(path: string, operation?: string) => Promise<T[]>;
  /** Who is trusted: a pull request review carrying the marker counts as the factory's only when the App wrote it. */
  trust?: TrustPolicy;
}

/** One inline comment of a review: a line on the right side of the diff. */
export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

/** One entry of `gh pr list --json`, with the recovery fields when they were asked for. */
interface GhPullRequestEntry {
  number: number;
  url: string;
  isDraft?: boolean;
  body?: string | null;
  state?: string;
  headRefOid?: string;
  baseRefName?: string;
  isCrossRepository?: boolean;
}

/** `gh pr view --json` with the fields `getPullRequest` names. */
interface GhPullRequestView {
  number: number;
  url: string;
  isDraft: boolean;
  state: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  title: string;
  body?: string | null;
}

/** A pull request the caller already holds: only its number is read. */
interface PullRequestReference {
  number: number;
}

export function pullRequestOperations({
  repo,
  call,
  json,
  listComments,
  postComment,
  pages,
  trust = {},
}: PullRequestDependencies) {
  async function findPullRequest({
    branch,
    marker,
    recovery,
  }: {
    branch: string;
    marker: string;
    recovery?: boolean;
  }) {
    // All states: a closed or merged pull request must be found so the caller never creates a duplicate.
    const list = await json<GhPullRequestEntry[]>([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      recovery
        ? "number,url,isDraft,body,state,headRefOid,baseRefName,isCrossRepository"
        : "number,url,isDraft,body,state",
    ]);
    const stateOf = (entry: GhPullRequestEntry) =>
      String(entry.state ?? "open").toLowerCase();
    const isSuperseded = (entry: GhPullRequestEntry) =>
      stateOf(entry) === "closed";
    // A closed, unmerged pull request is superseded by the new one, marked or hand-opened; the rest must be unambiguous.
    const contested = list.filter((entry) => !isSuperseded(entry));
    if (
      recovery &&
      (contested.length > 1 ||
        (contested.length === 1 && !findByMarker(contested, marker)))
    )
      throw new Error(
        "A conflicting pull request uses the publication branch; inspect it before retrying",
      );
    const marked = list.filter((entry) => findByMarker([entry], marker));
    // A merged pull request blocks whatever else is on the branch; an open one keeps its behaviour.
    const closed = list.filter(isSuperseded);
    const found =
      marked.find((entry) => stateOf(entry) === "merged") ??
      marked.find((entry) => stateOf(entry) !== "closed") ??
      closed[0];
    if (!found) return null;
    const superseded =
      stateOf(found) === "closed"
        ? closed.map(({ number, url }) => ({ number, url }))
        : undefined;
    return {
      number: found.number,
      url: found.url,
      draft: Boolean(found.isDraft),
      state: stateOf(found),
      ...(superseded ? { superseded } : {}),
      ...(recovery
        ? {
            head: found.headRefOid,
            baseBranch: found.baseRefName,
            crossRepository: found.isCrossRepository,
          }
        : {}),
    };
  }

  async function getPullRequest({ number }: PullRequestReference) {
    const pr = await json<GhPullRequestView>([
      "pr",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "number,url,isDraft,state,headRefName,headRefOid,baseRefName,isCrossRepository,title,body",
    ]);
    return {
      number: pr.number,
      url: pr.url,
      draft: Boolean(pr.isDraft),
      state: String(pr.state).toLowerCase(),
      branch: pr.headRefName,
      head: pr.headRefOid,
      baseBranch: pr.baseRefName,
      crossRepository: pr.isCrossRepository,
      title: pr.title,
      body: pr.body ?? "",
      // `gh pr view` has no association for the author; the REST issue endpoint serves pull requests too.
      author: restAuthor(
        await json<RestEntry>(["api", `repos/${repo}/issues/${number}`]),
      ),
    };
  }

  /** The body before the commit `head`, from the body's edit history (`bodyAsOfHead`). Reads only. */
  async function getPullRequestBodyAsOfHead({
    number,
    head,
  }: PullRequestReference & { head: string }) {
    const [owner, name] = repo.split("/");
    const commit = await json<{ commit?: { committer?: { date?: string } } }>([
      "api",
      `repos/${repo}/commits/${head}`,
    ]);
    const issue = await json<{
      body?: string | null;
      created_at: string;
      user?: { login?: string };
    }>(["api", `repos/${repo}/issues/${number}`]);
    const graph = await json<{
      data?: {
        repository?: {
          pullRequest?: {
            userContentEdits?: {
              nodes?: Array<{
                createdAt: string;
                editor?: { login?: string } | null;
                diff?: string | null;
              }>;
            } | null;
          } | null;
        } | null;
      };
    }>([
      "api",
      "graphql",
      "-f",
      "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){userContentEdits(first:100){nodes{createdAt editor{login} diff}}}}}",
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ]);
    const nodes =
      graph.data?.repository?.pullRequest?.userContentEdits?.nodes ?? [];
    const edits: BodyEdit[] = nodes.map((node) => ({
      createdAt: node.createdAt,
      editor: node.editor?.login ?? null,
      body: node.diff ?? "",
    }));
    return bodyAsOfHead({
      commitDate: commit.commit?.committer?.date ?? "",
      createdAt: issue.created_at,
      author: issue.user?.login ?? null,
      currentBody: issue.body ?? "",
      edits,
    });
  }

  async function createDraftPullRequest({
    branch,
    base,
    title,
    body,
  }: {
    branch: string;
    base: string;
    title: string;
    body: string;
  }) {
    const out = await call(
      [
        "pr",
        "create",
        "--repo",
        repo,
        "--draft",
        "--head",
        branch,
        "--base",
        base,
        "--title",
        title,
        "--body-file",
        "-",
      ],
      body,
    );
    const url = out.trim().split("\n").at(-1)!;
    const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
    if (!Number.isInteger(number))
      throw new Error(
        `Could not read the pull request number from gh output: ${url}`,
      );
    return { number, url, draft: true };
  }

  async function updatePullRequest<PullRequest extends PullRequestReference>({
    pullRequest,
    body,
  }: {
    pullRequest: PullRequest;
    body: string;
  }) {
    await call(
      [
        "pr",
        "edit",
        String(pullRequest.number),
        "--repo",
        repo,
        "--body-file",
        "-",
      ],
      body,
    );
    return pullRequest;
  }

  async function postReviewComment({
    pullRequest: { number },
    marker,
    body,
  }: {
    pullRequest: PullRequestReference;
    marker: string;
    body: string;
  }) {
    const existing = findByMarker(await listComments(number), marker);
    const comment = existing ?? (await postComment(number, body));
    return {
      id: comment.id,
      bodyPresent: !existing || existing.body === body,
    };
  }

  /** The right-side lines of the diff, by path: every page of the pull request's files. Reads only. */
  async function readPullRequestDiffLines({
    pullRequest: { number },
  }: {
    pullRequest: PullRequestReference;
  }): Promise<Map<string, Set<number>>> {
    return diffLinesOf(
      await pages<GhPullRequestFile>(
        `repos/${repo}/pulls/${number}/files`,
        INLINE_REVIEW_OPERATIONS.files,
      ),
    );
  }

  /**
   * One `COMMENT` review at `commit` holding `comments`, unless a review by the factory already carries `marker`.
   * -> `{ posted: false }` for an existing review, `{ posted: true, id }` for a new one.
   */
  async function postInlineReview({
    pullRequest: { number },
    commit,
    marker,
    body,
    comments,
  }: {
    pullRequest: PullRequestReference;
    commit: string;
    marker: string;
    body: string;
    comments: InlineComment[];
  }) {
    const reviews = await pages<{
      body?: string | null;
      user?: { login?: string | null } | null;
    }>(
      `repos/${repo}/pulls/${number}/reviews`,
      INLINE_REVIEW_OPERATIONS.reviews,
    );
    const ours = reviews.filter(
      (review) =>
        !trust.appLogin ||
        review.user?.login?.toLowerCase() === trust.appLogin.toLowerCase(),
    );
    if (findByMarker(ours, marker)) return { posted: false as const };
    const created = JSON.parse(
      (await call(
        [
          "api",
          "--method",
          "POST",
          `repos/${repo}/pulls/${number}/reviews`,
          "--input",
          "-",
        ],
        JSON.stringify({
          commit_id: commit,
          event: "COMMENT",
          body,
          comments,
        }),
        undefined,
        INLINE_REVIEW_OPERATIONS.post,
      )) || "null",
    ) as { id?: number } | null;
    return { posted: true as const, id: created?.id ?? null };
  }

  async function markReady<PullRequest extends PullRequestReference>({
    pullRequest,
  }: {
    pullRequest: PullRequest;
  }) {
    await call(["pr", "ready", String(pullRequest.number), "--repo", repo]);
    return { ...pullRequest, draft: false };
  }

  // `gh pr ready --undo` is GitHub's `convertPullRequestToDraft`. Converting a draft again changes nothing.
  async function markDraft<PullRequest extends PullRequestReference>({
    pullRequest,
  }: {
    pullRequest: PullRequest;
  }) {
    await call([
      "pr",
      "ready",
      String(pullRequest.number),
      "--repo",
      repo,
      "--undo",
    ]);
    return { ...pullRequest, draft: true };
  }
  return {
    findPullRequest,
    getPullRequest,
    getPullRequestBodyAsOfHead,
    createDraftPullRequest,
    updatePullRequest,
    postReviewComment,
    readPullRequestDiffLines,
    postInlineReview,
    markReady,
    markDraft,
  };
}
