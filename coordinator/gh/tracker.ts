// The gh tracker: the repository's gh transport under the writer credential, issue comments, and the label, pull
// request and discussion operations composed over them. Private to `coordinator/gh.ts`.
import { issueLabelOperations } from "./issue-labels.ts";
import { pullRequestOperations } from "./pull-requests.ts";
import { createDiscussionReader } from "./discussion.ts";
import { conversationLock } from "./conversation-lock.ts";
import type { GhCall } from "./issue-labels.ts";
import type { GhJson } from "./pull-requests.ts";
import type { GhPages } from "./discussion.ts";
import type { GhRunner } from "./command-runner.ts";
import type { TrustPolicy } from "../trusted-text.ts";

/**
 * The repository the tracker writes to (`owner/name`, required), the gh runner (the writer session's, token already set)
 * and the session's secrets, which a label failure never carries.
 */
interface GhTrackerSettings {
  repo?: string;
  gh: GhRunner;
  secrets: () => readonly string[];
  /** Who is trusted besides owners and collaborators: the run's own App identity. */
  trust?: TrustPolicy;
}

/** An issue comment, as far as the tracker reads it (unvalidated JSON; GitHub sends its body as a string). */
interface GhIssueComment {
  id: number;
  body?: string;
}

/** A top-level issue to create. */
export interface NewIssue {
  title: string;
  body: string;
  labels: string[];
}

export function createGhTracker({
  repo,
  gh,
  secrets,
  trust = {},
}: GhTrackerSettings) {
  if (!repo) throw new Error("gh tracker requires a repo (owner/name)");
  const call: GhCall = (args, input, signal, operation, activityLabel) =>
    gh(args, {
      ...(input !== undefined ? { input } : {}),
      ...(signal ? { signal } : {}),
      ...(operation ? { operation, activityLabel } : {}),
    });
  const json: GhJson = async <T>(args: string[]) =>
    JSON.parse((await call(args)) || "null") as T;
  const pages: GhPages = async <T>(path: string) => {
    const data = await json<T[][] | null>([
      "api",
      path,
      "--paginate",
      "--slurp",
    ]);
    return (data ?? []).flat();
  };

  const listComments = async (issue: number) =>
    pages<GhIssueComment>(`repos/${repo}/issues/${issue}/comments`);

  async function postComment(issue: number, body: string) {
    const created = JSON.parse(
      (await call(
        [
          "api",
          "--method",
          "POST",
          `repos/${repo}/issues/${issue}/comments`,
          "--input",
          "-",
        ],
        JSON.stringify({ body })
      )) || "null"
    ) as GhIssueComment | null;
    return { id: created?.id ?? null };
  }

  async function updateComment(issue: number, id: number, body: string) {
    const updated = JSON.parse(
      (await call(
        [
          "api",
          "--method",
          "PATCH",
          `repos/${repo}/issues/comments/${id}`,
          "--input",
          "-",
        ],
        JSON.stringify({ body })
      )) || "null"
    ) as GhIssueComment | null;
    return { id: updated?.id ?? id };
  }

  async function createIssue(issue: NewIssue) {
    const created = JSON.parse(
      (await call(
        ["api", "--method", "POST", `repos/${repo}/issues`, "--input", "-"],
        JSON.stringify(issue)
      )) || "null"
    ) as { number?: number } | null;
    return { number: created?.number ?? null };
  }

  const { lockConversation } = conversationLock({ repo, secrets, call });
  const { readIssueLabels, addIssueLabel, removeIssueLabel } =
    issueLabelOperations({ repo, secrets, call });
  const {
    findPullRequest,
    getPullRequest,
    createDraftPullRequest,
    updatePullRequest,
    postReviewComment,
    markReady,
  } = pullRequestOperations({ repo, call, json, listComments, postComment });
  const { readDiscussion } = createDiscussionReader({
    repo,
    json,
    pages,
    trust,
  });
  return {
    listComments,
    createComment: async (issue: number, body: string) =>
      postComment(issue, body),
    updateComment: async (issue: number, id: number, body: string) =>
      updateComment(issue, id, body),
    createIssue,
    readIssueLabels,
    addIssueLabel,
    removeIssueLabel,
    findPullRequest,
    getPullRequest,
    createDraftPullRequest,
    updatePullRequest,
    postReviewComment,
    markReady,
    readDiscussion,
    lockConversation,
  };
}
