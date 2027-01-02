// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { completeReview, createGitPublisher } from "./publication.ts";
import {
  commitChange,
  environment,
  fakeTracker,
  reviewable,
} from "./publication-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

async function screenshots(root: string, label: string, names: string[]) {
  const directory = join(root, label);
  await mkdir(directory, { recursive: true });
  return Promise.all(
    names.map(async (name) => {
      const path = join(directory, name);
      await writeFile(path, Buffer.concat([PNG, Buffer.from(label + name)]));
      return { name, path };
    }),
  );
}

const files = (remote: string, ref: string) =>
  git(remote, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);

test("screenshots go to one orphan branch, one folder per pull request, without touching the others", () =>
  environment(async ({ root, remote, work }) => {
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
      repo: "o/r",
    });
    const first = await publisher.publishScreenshots({
      pullNumber: 7,
      runId: "run-a",
      codeCommit: "c".repeat(40),
      files: await screenshots(root, "a", ["one.png", "two.png"]),
    });
    assert.match(first.commit, /^[0-9a-f]{40}$/u);
    assert.deepEqual(first.urls, [
      `https://github.com/o/r/blob/${first.commit}/pr-7/run-a/one.png?raw=true`,
      `https://github.com/o/r/blob/${first.commit}/pr-7/run-a/two.png?raw=true`,
    ]);
    assert.match(
      git(remote, "log", "-1", "--format=%B", "pr-screenshots"),
      /Code commit: c{40}/u,
    );
    assert.equal(
      git(remote, "rev-list", "--max-parents=0", "pr-screenshots").split("\n")
        .length,
      1,
    );
    await publisher.publishScreenshots({
      pullNumber: 8,
      runId: "run-b",
      codeCommit: "b".repeat(40),
      files: await screenshots(root, "b", ["x.png"]),
    });
    const third = await publisher.publishScreenshots({
      pullNumber: 7,
      runId: "run-c",
      codeCommit: "d".repeat(40),
      files: await screenshots(root, "c", ["three.png"]),
    });
    // Every run's commit records the code it reviewed, not only the first.
    assert.match(
      git(remote, "log", "-1", "--format=%B", third.commit),
      /Code commit: d{40}/u,
    );
    assert.deepEqual(files(remote, "pr-screenshots"), [
      "pr-7/run-a/one.png",
      "pr-7/run-a/two.png",
      "pr-7/run-c/three.png",
      "pr-8/run-b/x.png",
    ]);
    // The first run's links still resolve to its files.
    assert.equal(
      git(remote, "ls-tree", "-r", "--name-only", first.commit)
        .split("\n")
        .includes("pr-7/run-a/one.png"),
      true,
    );
    // No file of the product branches, so the branch shares no history with them.
    assert.equal(git(remote, "rev-list", "--count", "pr-screenshots"), "3");
  }));

test("a push the remote rejects is retried on the new tip, never forced", () =>
  environment(async ({ root, remote, work }) => {
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
      repo: "o/r",
    });
    await publisher.publishScreenshots({
      pullNumber: 1,
      runId: "r1",
      codeCommit: "e".repeat(40),
      files: await screenshots(root, "a", ["a.png"]),
    });
    let rival = false;
    const racing = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
      repo: "o/r",
      beforeScreenshotPush: () => {
        if (rival) return;
        rival = true;
        const other = join(root, "rival");
        git(root, "clone", "-q", "--branch", "pr-screenshots", remote, other);
        git(other, "config", "user.email", "r@example.invalid");
        git(other, "config", "user.name", "rival");
        git(other, "commit", "-q", "--allow-empty", "-m", "rival");
        git(other, "push", "-q", "origin", "pr-screenshots");
      },
    });
    const raced = await racing.publishScreenshots({
      pullNumber: 2,
      runId: "r2",
      codeCommit: "f".repeat(40),
      files: await screenshots(root, "b", ["b.png"]),
    });
    // The links name the commit that landed, not the one the rival's push made stale.
    assert.equal(raced.commit, git(remote, "rev-parse", "pr-screenshots"));
    assert.deepEqual(raced.urls, [
      `https://github.com/o/r/blob/${raced.commit}/pr-2/r2/b.png?raw=true`,
    ]);
    assert.deepEqual(files(remote, "pr-screenshots"), [
      "pr-1/r1/a.png",
      "pr-2/r2/b.png",
    ]);
    assert.equal(
      git(remote, "log", "--format=%s", "-3", "pr-screenshots")
        .split("\n")
        .includes("rival"),
      true,
    );
  }));

test("the review comment embeds the published images; a publication failure is noted and never fails the review", () =>
  environment(async ({ root, remote, work }) => {
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "factory/issue-8");
    const reviewed = await commitChange(work, "reviewed\n");
    const bodies: string[] = [];
    await directPushPublisher({
      secrets: () => [],
      repositoryPath: work,
    }).publishBranch({
      branch: "factory/issue-8",
      commit: reviewed,
      startingCommit: main,
    });
    const tracker = {
      ...fakeTracker([]),
      async postReviewComment({ body }: { body: string }) {
        bodies.push(body);
        return { id: 1 };
      },
      async findPullRequest() {
        return { number: 3, url: "u", draft: true };
      },
    };
    const publication = {
      git: directPushPublisher({
        secrets: () => [],
        repositoryPath: work,
        repo: "o/r",
      }),
      tracker,
    };
    const shots = await screenshots(root, "s", ["home.png"]);
    // The commit the screenshots were taken at, which is not the head pushed for review: the reviewer committed after.
    const shotsAt = "5".repeat(40);
    await completeReview({
      publication,
      screenshots: shots,
      screenshotsCommit: shotsAt,
      ...reviewable(reviewed, { startingCommit: main }),
    });
    assert.match(
      git(remote, "log", "-1", "--format=%B", "pr-screenshots"),
      new RegExp(`Code commit: ${shotsAt}`, "u"),
    );
    assert.doesNotMatch(
      git(remote, "log", "-1", "--format=%B", "pr-screenshots"),
      new RegExp(`Code commit: ${reviewed}`, "u"),
    );
    assert.match(
      bodies[0]!,
      /!\[home\.png\]\(https:\/\/github\.com\/o\/r\/blob\/[0-9a-f]{40}\/pr-3\/[^/]+\/home\.png\?raw=true\)/u,
    );
    assert.doesNotMatch(bodies[0]!, /blob\/pr-screenshots/u);

    const broken = {
      ...publication,
      git: {
        ...publication.git,
        publishScreenshots: async () => {
          throw new Error("remote said no");
        },
      },
    };
    await completeReview({
      publication: broken,
      screenshots: shots,
      screenshotsCommit: shotsAt,
      ...reviewable(reviewed, { startingCommit: main }),
    });
    assert.match(bodies[1]!, /could not be published/u);
    assert.doesNotMatch(bodies[1]!, /!\[/u);

    const review = reviewable(reviewed, { startingCommit: main });
    await completeReview({
      publication,
      screenshots: shots,
      screenshotsCommit: shotsAt,
      ...review,
      state: {
        ...review.state,
        pullRequestReview: {
          targetBranch: "main",
          mergeBase: main,
          head: reviewed,
        },
        reviewPrReview: true,
        reviewFindings: [],
        reviewDetails: "I traced the screenshot path.",
      },
    });
    assert.match(
      String(bodies[2]),
      /### Browser validation screenshots[\s\S]+<summary>Review evidence<\/summary>[\s\S]+I traced the screenshot path\.[\s\S]+<\/details>\s*$/u,
    );
  }));

const PLACEHOLDER =
  "Screenshots: pending review (implementation has no browser)";
const FOOTER =
  "<!-- software-factory-run:issue-8 -->\nStarting commit: abc\nHead: old\n";

// A published branch whose pull request carries `live`, and a tracker that records the order of its calls.
async function blockRun({
  root,
  work,
  live,
  edits = async () => undefined,
  pullRequestReview = { factoryOwned: true },
  withScreenshots = true,
  publish,
  rewrite,
}: {
  root: string;
  work: string;
  live: string | (() => string);
  edits?: (body: string) => Promise<unknown>;
  pullRequestReview?: { factoryOwned: boolean } | undefined | null;
  withScreenshots?: boolean;
  publish?: () => Promise<{ urls: string[] }>;
  // The model's body, which an implementation run writes whole when its edit is required.
  rewrite?: string;
}) {
  const main = git(work, "rev-parse", "main");
  git(work, "checkout", "-q", "-b", "factory/issue-8");
  const reviewed = await commitChange(work, "reviewed\n");
  const publisher = directPushPublisher({
    secrets: () => [],
    repositoryPath: work,
    repo: "o/r",
  });
  await publisher.publishBranch({
    branch: "factory/issue-8",
    commit: reviewed,
    startingCommit: main,
  });
  const order: string[] = [];
  const written: string[] = [];
  const comments: string[] = [];
  const pullRequest = { number: 3, url: "u", draft: true, body: "stale" };
  const tracker = {
    ...fakeTracker([], pullRequest),
    async getPullRequest() {
      order.push("read");
      return { ...pullRequest, body: typeof live === "string" ? live : live() };
    },
    async updatePullRequest({ body }: { body: string }) {
      order.push("write");
      await edits(body);
      written.push(body);
      return pullRequest;
    },
    async postReviewComment({ body }: { body: string }) {
      order.push("comment");
      comments.push(body);
      return { id: 1 };
    },
  };
  const publisherWithShots = publish
    ? { ...publisher, publishScreenshots: publish }
    : publisher;
  const { task, state } = reviewable(reviewed, { startingCommit: main });
  const result = await completeReview({
    publication: { git: publisherWithShots, tracker },
    task,
    state: {
      ...state,
      publication: { branch: "factory/issue-8", commit: reviewed, pullRequest },
      ...(pullRequestReview ? { pullRequestReview } : {}),
      ...(rewrite === undefined
        ? {}
        : { prEditRequired: true, prBody: rewrite }),
    } as never,
    screenshots: withScreenshots
      ? await screenshots(root, "s", ["home.png"])
      : [],
    screenshotsCommit: reviewed,
  });
  return { order, written, comments, result };
}

test("a head that did not move gets the block, replacing the placeholder, and keeps the human's text", () =>
  environment(async ({ root, work }) => {
    const live = `## Summary\nMine\n\n## Evidence\n${PLACEHOLDER}\nMy note\n\n${FOOTER}`;
    const { written, order, comments } = await blockRun({ root, work, live });
    assert.equal(written.length, 1);
    assert.match(
      written[0]!,
      /^## Summary\nMine\n\n## Evidence\n<!-- software-factory:review-screenshots -->/u,
    );
    assert.match(written[0]!, /home\.png/u);
    assert.doesNotMatch(written[0]!, /pending review/u);
    assert.ok(written[0]!.includes("\nMy note\n"));
    assert.ok(written[0]!.endsWith(FOOTER));
    // Read, then write, then comment; the comment still embeds the image.
    assert.deepEqual(order, ["read", "write", "comment"]);
    assert.match(comments[0]!, /!\[home\.png\]/u);
  }));

test("the body is read again just before the write and the write is built from that read", () =>
  environment(async ({ root, work }) => {
    let reads = 0;
    const { written } = await blockRun({
      root,
      work,
      live: () => `## Evidence\nedit ${++reads}\n\n${FOOTER}`,
    });
    assert.equal(reads, 1);
    assert.match(written[0]!, /edit 1/u);
  }));

test("an implementation run's whole-body rewrite still ends with the block", () =>
  environment(async ({ root, work }) => {
    const live = `## Evidence\n${PLACEHOLDER}\n\n${FOOTER}`;
    const { written } = await blockRun({
      root,
      work,
      live,
      pullRequestReview: undefined,
    });
    assert.equal(written.length, 1);
    assert.match(written[0]!, /home\.png/u);
    assert.doesNotMatch(written[0]!, /pending review/u);
  }));

test("a pull request the factory does not own keeps its body", () =>
  environment(async ({ root, work }) => {
    const { written, comments } = await blockRun({
      root,
      work,
      live: `## Evidence\nE\n\n${FOOTER}`,
      pullRequestReview: { factoryOwned: false },
    });
    assert.deepEqual(written, []);
    assert.match(comments[0]!, /!\[home\.png\]/u);
  }));

test("a review without screenshots leaves the body alone", () =>
  environment(async ({ root, work }) => {
    const { written, order } = await blockRun({
      root,
      work,
      live: `## Evidence\n${PLACEHOLDER}\n\n${FOOTER}`,
      withScreenshots: false,
    });
    assert.deepEqual(written, []);
    assert.deepEqual(order, ["read", "comment"]);
  }));

test("a publish failure leaves the body untouched", () =>
  environment(async ({ root, work }) => {
    const { written, comments, order } = await blockRun({
      root,
      work,
      live: `## Evidence\n${PLACEHOLDER}\n\n${FOOTER}`,
      publish: async () => {
        throw new Error("remote said no");
      },
    });
    assert.deepEqual(written, []);
    assert.deepEqual(order, ["comment"]);
    assert.match(comments[0]!, /could not be published/u);
  }));

test("a failed edit of the block alone still posts the comment, with a fixed line, and completes the review", () =>
  environment(async ({ root, work }) => {
    const { comments, result } = await blockRun({
      root,
      work,
      live: `## Evidence\nE\n\n${FOOTER}`,
      edits: async () => {
        throw new Error("gh said no");
      },
    });
    assert.match(
      comments[0]!,
      /could not be written into the pull request body/u,
    );
    assert.doesNotMatch(comments[0]!, /gh said no/u);
    assert.equal(result.pullRequest?.draft, false);
  }));

const OLD_BLOCK = [
  "<!-- software-factory:review-screenshots -->",
  "Screenshots taken at `abcdef0` by run `earlier`.",
  "",
  "| Screenshot | After |",
  "| --- | --- |",
  "| `old.png` | ![old.png](https://x/old.png) |",
  "<!-- /software-factory:review-screenshots -->",
].join("\n");

test("a review that publishes no screenshots keeps the existing block and says the head moved", () =>
  environment(async ({ root, work }) => {
    const { written, comments } = await blockRun({
      root,
      work,
      live: `## Evidence\n${OLD_BLOCK}\n\n${FOOTER}`,
      withScreenshots: false,
    });
    assert.equal(written.length, 1);
    assert.ok(written[0]!.includes("old.png"));
    assert.match(written[0]!, /published no new screenshots; the head is now/u);
    assert.ok(written[0]!.endsWith(FOOTER));
    assert.doesNotMatch(comments[0]!, /could not be written/u);
  }));

test("a failed screenshot publish leaves the body untouched, an existing block included", () =>
  environment(async ({ root, work }) => {
    const { written, comments } = await blockRun({
      root,
      work,
      live: `## Evidence\n${OLD_BLOCK}\n\n${FOOTER}`,
      publish: async () => {
        throw new Error("remote said no");
      },
    });
    assert.equal(written.length, 0);
    assert.match(comments[0]!, /could not be published/u);
  }));

test("a whole-body rewrite by a review that publishes nothing still ends with the earlier block", () =>
  environment(async ({ root, work }) => {
    const { written } = await blockRun({
      root,
      work,
      live: `## Evidence\n${OLD_BLOCK}\n\n${FOOTER}`,
      pullRequestReview: null,
      withScreenshots: false,
      rewrite: `## Summary\nModel\n\n## Evidence\n${PLACEHOLDER}\n`,
    });
    assert.equal(written.length, 1);
    assert.ok(written[0]!.includes("old.png"));
    assert.doesNotMatch(written[0]!, /pending review/u);
    assert.ok(written[0]!.includes("## Summary\nModel"));
  }));

test("a review that publishes nothing never claims a failed block write when the body cannot be read", () =>
  environment(async ({ root, work }) => {
    const { comments } = await blockRun({
      root,
      work,
      live: () => {
        throw new Error("gh said no");
      },
      withScreenshots: false,
    });
    assert.doesNotMatch(comments[0]!, /could not be written/u);
  }));
