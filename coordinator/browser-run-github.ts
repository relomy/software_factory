// The GitHub writers of a coordinator run, held in memory: what was pushed, the one pull request and its review
// comments. Not a test file.
import { readFile } from "node:fs/promises";

export interface FakePullRequest {
  branch: string;
  head: string;
}

export function fakeGitHub(reviewed?: FakePullRequest) {
  const comments: string[] = [];
  // What the fake screenshot branch was asked to publish: the pull request and its files, read when asked.
  const screenshots: {
    pullNumber?: number;
    files: { name: string; bytes: Buffer }[];
  }[] = [];
  const published = new Map<string, string>(
    reviewed ? [[reviewed.branch, reviewed.head]] : []
  );
  const pullRequest = {
    number: 7,
    url: "https://example.invalid/pull/7",
    draft: true,
  };
  const tracker = {
    getPullRequest: async () => ({
      ...pullRequest,
      ...reviewed,
      state: "open",
      baseBranch: "main",
      crossRepository: false,
      author: { login: "operator", association: "OWNER" },
      body: "Unmarked pull request description",
    }),
    findPullRequest: async () => null,
    createDraftPullRequest: async () => pullRequest,
    postReviewComment: async ({ body }: { body: string }) => {
      comments.push(body);
      return { id: comments.length };
    },
    updatePullRequest: async () => {},
    markReady: async () => ({ ...pullRequest, draft: false }),
  };
  const publication = {
    git: {
      workflowFilesChanged: async () => [],
      publishScreenshots: async ({
        pullNumber,
        files,
      }: {
        pullNumber?: number;
        files: { name: string; path: string }[];
      }) => {
        screenshots.push({
          pullNumber,
          files: await Promise.all(
            files.map(async ({ name, path }) => ({
              name,
              bytes: await readFile(path),
            }))
          ),
        });
        return {
          urls: files.map(
            ({ name }) => `https://example.invalid/pr-${pullNumber}/${name}`
          ),
        };
      },
      remoteBranchSha: async ({ branch }: { branch: string }) =>
        published.get(branch) ?? null,
      publishBranch: async (push: { branch: string; commit: string }) => {
        published.set(push.branch, push.commit);
        return push;
      },
    },
    tracker,
  };
  return {
    comments,
    screenshots,
    writers: {
      identity: { mode: "gh-fallback", login: null },
      tracker,
      publication,
      discussionReader: async () => [],
      report: { local: true },
    },
  };
}
