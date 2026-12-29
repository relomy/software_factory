// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SavedTitleCheck } from "./invalid-pr-title.ts";
import type { publishDraftPullRequest } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  copySeed,
  seedDirectory,
} from "../scripts/test-support/seed-template.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";

// Shared by the publication tests that run against a real temporary Git repository.
type PublishState = Parameters<typeof publishDraftPullRequest>[0]["state"];

export interface FixturePullRequest {
  number: number;
  url?: string;
  draft?: boolean;
  state?: string;
  superseded?: { number: number; url: string }[];
}

// What a fake tracker was asked, as the request object it received.
export type TrackerRequest = Record<string, unknown>;
interface ReadyRequest {
  pullRequest: FixturePullRequest | null | undefined;
}

export type Call = [string, TrackerRequest];

// What the publication tests read of the saved run `runTask` returns. `SavedRun` leaves `blocker`, `questions`,
// `prTitle` and the pull request's number unchecked, so the tests name them here.
export interface RunView {
  status?: string;
  reasonKind?: string;
  reason?: string;
  questions?: string[];
  startingCommit?: string;
  currentHead?: string;
  prTitle?: string;
  titleCheck?: SavedTitleCheck;
  publication?: {
    branch?: string;
    commit?: string;
    pullRequest?: { number?: number } | null;
  };
}

export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};

export async function environment(
  body: (paths: {
    root: string;
    remote: string;
    work: string;
    stateDirectory: string;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "factory-publication-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    // The first commit is the same for every test, so it is built once per process and copied; only the work
    // repository's origin URL names the seed, and the copy rewrites it.
    copySeed(
      await seedDirectory("publication", async (directory) => {
        createScratchRepo(join(directory, "remote.git"), { bare: true });
        createScratchRepo(join(directory, "work"));
        await writeFile(join(directory, "work", "f.txt"), "one\n");
        git(join(directory, "work"), "add", ".");
        git(join(directory, "work"), "commit", "-q", "-m", "one");
        git(
          join(directory, "work"),
          "remote",
          "add",
          "origin",
          join(directory, "remote.git"),
        );
      }),
      root,
      ["work/.git/config"],
    );
    await body({ root, remote, work, stateDirectory: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function commitChange(work: string, text: string) {
  await writeFile(join(work, "f.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  return git(work, "rev-parse", "HEAD");
}

export function fakeTracker(
  calls: Call[],
  existing: FixturePullRequest | null = null,
) {
  return {
    async findPullRequest(args: TrackerRequest) {
      calls.push(["find", args]);
      return existing;
    },
    async createDraftPullRequest(args: TrackerRequest) {
      calls.push(["create", args]);
      return { number: 7, url: "https://example.invalid/pull/7", draft: true };
    },
    async postReviewComment(args: TrackerRequest) {
      calls.push(["comment", args]);
      return { id: 1 };
    },
    async markReady({ pullRequest }: ReadyRequest) {
      return pullRequest ? { ...pullRequest, draft: false } : pullRequest;
    },
  };
}

export function runner(order: string[], head: string) {
  return {
    async run(phase: string, context: { currentHead: string }) {
      order.push(phase);
      if (phase === "implementation")
        return {
          result: "implemented",
          head,
          ...prTextFields,
          prTitle: "feat: do it",
        };
      if (phase === "checks") return { result: "passed" };
      return {
        result: "reviewed",
        reviewedHead: context.currentHead,
        head: context.currentHead,
      };
    },
  };
}

export const task = {
  id: "issue-8",
  title: "Do it",
  request: "r",
  input: {},
};
export const prBody =
  "## Summary\nA\n## Evidence\nBefore and after\n## Merge Danger\nDoor and blast radius";

export const reviewable = (
  commit: string,
  extra: {
    startingCommit?: string;
    // A review's saved comparison is typed more strictly by `completeReview`; no caller passes one.
    state?: Partial<Omit<PublishState, "pullRequestReview">>;
  } = {},
) => ({
  task,
  state: {
    currentHead: commit,
    startingCommit: extra.startingCommit,
    prTitle: "feat: do it",
    prBody,
    // Every saved run has these; the review comment's handoff tier is read from them.
    reviewedHeads: [],
    history: [],
    events: [],
    ...extra.state,
  },
});
