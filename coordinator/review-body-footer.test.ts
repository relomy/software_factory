// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { completeReview } from "./publication.ts";
import {
  commitChange,
  environment,
  fakeTracker,
  reviewable,
} from "./publication-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const TEXT =
  "## Summary\nSame cause as #12.\n## Evidence\nE\n## Merge Danger\nD";

// A review whose fix moved the head of the pull request, so the body's footer is updated; `pullRequestReview` is set
// for a pull request review and left out for an implement run.
async function updatedBody(
  work: string,
  pullRequestReview: { factoryOwned: boolean } | undefined,
  live = TEXT,
) {
  const main = git(work, "rev-parse", "main");
  git(work, "checkout", "-q", "-b", "factory/issue-8");
  const first = await commitChange(work, "first\n");
  const publisher = directPushPublisher({
    secrets: () => [],
    repositoryPath: work,
    repo: "o/r",
  });
  await publisher.publishBranch({
    branch: "factory/issue-8",
    commit: first,
    startingCommit: main,
  });
  const fixed = await commitChange(work, "fixed\n");
  const pullRequest = { number: 3, url: "u", draft: true, body: live };
  const bodies: string[] = [];
  const tracker = {
    ...fakeTracker([], pullRequest),
    async getPullRequest() {
      return pullRequest;
    },
    async updatePullRequest({ body }: { body: string }) {
      bodies.push(body);
      return pullRequest;
    },
  };
  const { task, state } = reviewable(fixed, { startingCommit: main });
  await completeReview({
    publication: { git: publisher, tracker },
    task,
    state: {
      ...state,
      prBody: TEXT,
      publication: { branch: "factory/issue-8", commit: first, pullRequest },
      ...(pullRequestReview ? { pullRequestReview } : {}),
    } as never,
  });
  return bodies[0]!;
}

test("a pull request review's fix changes only the footer's Head, never the person's issue reference", () =>
  environment(async ({ work }) => {
    const body = await updatedBody(
      work,
      { factoryOwned: true },
      `${TEXT}\n\n<!-- software-factory-run:issue-8 -->\nHead: old\n`,
    );
    assert.match(body, /^## Summary\nSame cause as #12\.\n/u);
    assert.doesNotMatch(body, /Refs #12/u);
    assert.match(body, /\nHead: [0-9a-f]{40}\n$/u);
  }));

test("an implement run's text still has its issue reference repaired when the head moves", () =>
  environment(async ({ work }) => {
    const body = await updatedBody(work, undefined);
    assert.match(body, /Refs #12\./u);
  }));

test("a pull request review keeps the text before the footer byte for byte, whitespace included", () =>
  environment(async ({ work }) => {
    const text = "## Summary\nSame cause as #12.  \n## Evidence\nE\n";
    const live = `${text}<!-- software-factory-run:issue-8 -->\nStarting commit: abc\nHead: old\n`;
    const body = await updatedBody(work, { factoryOwned: true }, live);
    assert.ok(
      body.startsWith(`${text}<!-- software-factory-run:issue-8 -->\n`),
    );
    assert.match(
      body,
      /\n<!-- software-factory-run:issue-8 -->\nStarting commit: abc\nHead: [0-9a-f]{40}\n$/u,
    );
  }));
