// The gh tracker: the repository's gh transport under the writer credential, issue comments, and the label, pull
// request and discussion operations composed over them. Private to `coordinator/gh.ts`.
import { credentialToken } from "../writer-session.ts";
import { issueLabelOperations } from "./issue-labels.ts";
import { pullRequestOperations } from "./pull-requests.ts";
import { createDiscussionReader } from "./discussion.ts";
import { createGhRunner } from "./command-runner.ts";
import type { GhCall } from "./issue-labels.ts";
import type { GhJson } from "./pull-requests.ts";
import type { GhPages } from "./discussion.ts";
import type { GhRunner } from "./command-runner.ts";

/**
 * The repository the tracker writes to (`owner/name`, required), the gh runner, and the writer credential (a token
 * or `{ token }`; absent, gh's own login is used).
 */
interface GhTrackerSettings {
  repo?: string;
  gh?: GhRunner;
  credential?: unknown;
}

/** An issue comment, as far as the tracker reads it (unvalidated JSON; GitHub sends its body as a string). */
interface GhIssueComment {
  id: number;
  body?: string;
}

export function createGhTracker({
  repo,
  gh = createGhRunner(),
  credential,
}: GhTrackerSettings = {}) {
  if (!repo) throw new Error("gh tracker requires a repo (owner/name)");
  const token = credentialToken(credential);
  const env = token ? { GH_TOKEN: token } : undefined;
  const call: GhCall = (args, input, signal, operation, activityLabel) =>
    gh(args, {
      ...(env ? { env } : {}),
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

  const { readIssueLabels, addIssueLabel, removeIssueLabel } =
    issueLabelOperations({ repo, token, call });
  const {
    findPullRequest,
    getPullRequest,
    createDraftPullRequest,
    updatePullRequest,
    postReviewComment,
    markReady,
  } = pullRequestOperations({ repo, call, json, listComments, postComment });
  const { readDiscussion } = createDiscussionReader({ repo, json, pages });
  return {
    listComments,
    createComment: async (issue: number, body: string) =>
      postComment(issue, body),
    updateComment: async (issue: number, id: number, body: string) =>
      updateComment(issue, id, body),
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
  };
}
