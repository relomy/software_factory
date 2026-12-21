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
  }));
