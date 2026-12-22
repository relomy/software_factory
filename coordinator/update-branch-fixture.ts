// A pull request that has fallen behind its base, as real git repositories: a bare origin, a seed clone that makes the
// commits, and the operator's checkout the command runs in. Test support for `update-branch.test.ts`.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pullRequestTarget } from "./activity.ts";
import { gitChildEnv } from "./git-env.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import type {
  UpdateBranchDependencies,
  UpdateBranchPullRequest,
} from "./update-branch.ts";

export const PR_BRANCH = "factory/task-1";

export function commitFiles(
  repository: string,
  files: Record<string, string>,
  message: string,
) {
  for (const [name, text] of Object.entries(files)) {
    const path = join(repository, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    git(repository, "add", "--", name);
  }
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

const SEED_TEXT = Array.from({ length: 12 }, (_, line) => `line ${line + 1}`)
  .join("\n")
  .concat("\n");

/** Replaces line `number` (1-based) of the seed file's text. */
export function seedWith(number: number, text: string) {
  return SEED_TEXT.split("\n")
    .map((line, index) => (index === number - 1 ? text : line))
    .join("\n");
}

export function scenario(root: string) {
  // The origin's path ends in `github.com/owner/repo.git`, so the checkout's `origin` names the repository the way a
  // real one does, and `repositorySlug` reads `owner/repo` from it without any network.
  mkdirSync(join(root, "github.com", "owner"), { recursive: true });
  const origin = createScratchRepo(
    join(root, "github.com", "owner", "repo.git"),
    { bare: true },
  );
  const seed = createScratchRepo(join(root, "seed"));
  git(seed, "remote", "add", "origin", origin);
  commitFiles(seed, { "a.txt": SEED_TEXT, "b.txt": "b\n" }, "seed");
  git(seed, "push", "-q", "origin", "main");
  git(seed, "switch", "-q", "-c", PR_BRANCH);
  const checkout = join(root, "checkout");
  const state = join(root, "state");
  mkdirSync(state);
  const comments: string[] = [];
  const labels: string[] = [];
  const facts = {
    title: "Change line 3",
    body: "Makes line 3 say something else.",
    state: "open",
    crossRepository: false,
    author: { login: "owner", association: "OWNER", type: "User" },
  };
  const remoteHead = () => git(origin, "rev-parse", `refs/heads/${PR_BRANCH}`);
  const pullRequest = (): UpdateBranchPullRequest => ({
    number: 7,
    url: "https://github.com/owner/repo/pull/7",
    draft: true,
    title: facts.title,
    body: facts.body,
    state: facts.state,
    branch: PR_BRANCH,
    head: remoteHead(),
    baseBranch: "main",
    crossRepository: facts.crossRepository,
    author: facts.author,
  });
  return {
    origin,
    seed,
    checkout,
    state,
    comments,
    labels,
    facts,
    remoteHead,
    /** Commits on the pull request's branch and publishes it. */
    onPullRequest(files: Record<string, string>, message = "pr change") {
      git(seed, "switch", "-q", PR_BRANCH);
      commitFiles(seed, files, message);
      git(seed, "push", "-q", "origin", PR_BRANCH);
    },
    /** Commits on the base and publishes it. */
    onBase(files: Record<string, string>, message = "base change") {
      git(seed, "switch", "-q", "main");
      const sha = commitFiles(seed, files, message);
      git(seed, "push", "-q", "origin", "main");
      return sha;
    },
    /** Clones the operator's checkout, once both sides have their commits. */
    clone() {
      execFileSync("git", ["clone", "-q", origin, checkout], {
        env: gitChildEnv(),
      });
    },
    pullRequest,
    /** The dependencies a command run is given, recording what it writes. */
    dependencies(
      overrides: Partial<UpdateBranchDependencies> = {},
    ): UpdateBranchDependencies & { records: unknown[] } {
      const records: unknown[] = [];
      return {
        records,
        repo: "owner/repo",
        trust: {},
        tracker: {
          getPullRequest: async () => pullRequest(),
          createComment: async (_issue: number, body: string) => {
            comments.push(body);
            return {};
          },
        },
        // The run is managed, as in production: the real activity tracker over a label transport that keeps
        // `labels` as the labels on the pull request.
        activity: {
          target: pullRequestTarget("owner/repo", 7),
          review: true,
          // As production passes it: a success clears only an attention label an earlier update-branch run set.
          clearOwnAttention: true,
          canonicalDirectory: state,
          createTracker: () => ({
            readIssueLabels: () => Promise.resolve([...labels]),
            addIssueLabel: ({ label }: { label: string }) => {
              if (!labels.includes(label)) labels.push(label);
              return Promise.resolve({});
            },
            removeIssueLabel: ({ label }: { label: string }) => {
              const index = labels.indexOf(label);
              if (index !== -1) labels.splice(index, 1);
              return Promise.resolve({});
            },
          }),
        },
        runChecks: async () => ({ passed: true }),
        writeRunRecord: async (record: unknown) => {
          records.push(record);
        },
        ...overrides,
      } as UpdateBranchDependencies & { records: unknown[] };
    },
  };
}
