// Shared fixture of the final-review tests: a work repository with a bare remote, the run's pull request text, a fake
// tracker that records each call in order, and the options that publish through a real Git publisher. Never GitHub.
// Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.ts";
import { createGitPublisher } from "./publication.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

/** The work repository, its bare remote and the state directory of one test. */
interface Environment {
  remote: string;
  work: string;
  stateDirectory: string;
}

interface PullRequest {
  number: number;
  url: string;
  draft: boolean;
}

/** What the engine passes the tracker, as far as the tests read it. */
export interface CommentArgs {
  body: string;
  marker: string;
  pullRequest: PullRequest;
}
export interface EditArgs {
  body: string;
  title?: string;
}
interface ReadyArgs {
  pullRequest: PullRequest;
}

/** One tracker call in the order it was made: a bare name, or a name with its arguments. */
export type TrackerEvent =
  string | ["comment", CommentArgs] | ["edit", EditArgs] | ["ready", ReadyArgs];

/** The fake tracker; a test may delete or replace `updatePullRequest`. */
export interface FakeTracker {
  findPullRequest(): Promise<null>;
  createDraftPullRequest(): Promise<PullRequest>;
  postReviewComment(args: CommentArgs): Promise<{ id: number }>;
  updatePullRequest?: (args: EditArgs) => Promise<void>;
  markReady(args: ReadyArgs): Promise<PullRequest>;
}

export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
export const task = {
  id: "issue-9",
  title: "Do it",
  request: "r",
  input: {},
};
export const prText = {
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};
export const reviewPrText = {
  prTitle: "feat: tighten behavior",
  prBody:
    "## Summary\nUpdated change\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};

export async function environment(
  body: (environment: Environment) => Promise<void>
) {
  const root = await mkdtemp(join(tmpdir(), "factory-final-review-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    createScratchRepo(remote, { bare: true });
    createScratchRepo(work);
    await writeFile(join(work, "f.txt"), "one\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "one");
    git(work, "remote", "add", "origin", remote);
    git(work, "checkout", "-q", "-b", "impl");
    await body({ remote, work, stateDirectory: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function commit(work: string, text: string) {
  await writeFile(join(work, "f.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  return git(work, "rev-parse", "HEAD");
}

export function fakeTracker(events: TrackerEvent[]): FakeTracker {
  return {
    async findPullRequest() {
      return null;
    },
    async createDraftPullRequest() {
      events.push("create-draft");
      return { number: 7, url: "https://example.invalid/pull/7", draft: true };
    },
    async postReviewComment(args) {
      events.push(["comment", args]);
      return { id: 1 };
    },
    async updatePullRequest(args) {
      events.push(["edit", args]);
    },
    async markReady(args) {
      events.push(["ready", args]);
      return { ...args.pullRequest, draft: false };
    },
  };
}

export function options(work: string, tracker: FakeTracker, report?: unknown) {
  return {
    coordinatorIdentity,
    startFromMain: { repositoryPath: work },
    publication: { git: createGitPublisher({ repositoryPath: work }), tracker },
    ...(report ? { report } : {}),
  };
}
