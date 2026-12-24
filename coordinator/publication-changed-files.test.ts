// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitPublisher } from "./publication.ts";
import { environment } from "./publication-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

async function commitFile(work: string, path: string, content: string) {
  await writeFile(join(work, path), content);
  git(work, "add", "-f", path);
  git(work, "commit", "-q", "-m", `write ${path}`);
  return git(work, "rev-parse", "HEAD");
}

const changedFiles = (work: string, startingCommit: string, commit: string) =>
  createGitPublisher({
    secrets: () => [],
    repositoryPath: work,
  }).changedFiles({ startingCommit, commit });

test("each changed path carries its net added and deleted line counts, not the sum of its commits", () =>
  environment(async ({ work }) => {
    await commitFile(work, "edited.txt", "one\ntwo\nthree\n");
    const startingCommit = await commitFile(work, "removed.txt", "a\nb\n");
    git(work, "checkout", "-q", "-b", "task");
    await commitFile(work, "edited.txt", "one\nTWO\nthree\nfour\n");
    await commitFile(work, "added.txt", "x\ny\nz\n");
    git(work, "rm", "-q", "removed.txt");
    git(work, "commit", "-q", "-m", "remove removed.txt");
    const head = await commitFile(
      work,
      "edited.txt",
      "one\n2\nthree\nfour\nfive\n",
    );

    assert.deepEqual(await changedFiles(work, startingCommit, head), [
      { path: "added.txt", added: 3, deleted: 0 },
      { path: "edited.txt", added: 3, deleted: 1 },
      { path: "removed.txt", added: 0, deleted: 2 },
    ]);
  }));

test("a path the history touched and then reverted stays listed with 0/0", () =>
  environment(async ({ work }) => {
    const startingCommit = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "task");
    await commitFile(work, "reverted.txt", "temporary\n");
    git(work, "rm", "-q", "reverted.txt");
    git(work, "commit", "-q", "-m", "remove reverted.txt");
    const head = git(work, "rev-parse", "HEAD");

    assert.deepEqual(await changedFiles(work, startingCommit, head), [
      { path: "reverted.txt", added: 0, deleted: 0 },
    ]);
  }));

test("a binary file is marked binary instead of counted", () =>
  environment(async ({ work }) => {
    const startingCommit = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "task");
    const head = await commitFile(work, "image.bin", "\0\u0001\u0002");

    assert.deepEqual(await changedFiles(work, startingCommit, head), [
      { path: "image.bin", binary: true },
    ]);
  }));

test("a commit builds on another only when it descends from it, not when it replaced it", () =>
  environment(async ({ work }) => {
    git(work, "checkout", "-q", "-b", "task");
    const reviewed = await commitFile(work, "a.txt", "a\n");
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    const builtOn = await commitFile(work, "b.txt", "b\n");
    assert.equal(
      await publisher.isAncestor({ ancestor: reviewed, commit: builtOn }),
      true,
    );
    writeFileSync(join(work, "c.txt"), "c\n");
    git(work, "add", "-f", "c.txt");
    git(work, "commit", "-q", "--amend", "-m", "replaced");
    const replaced = git(work, "rev-parse", "HEAD");
    assert.equal(
      await publisher.isAncestor({ ancestor: builtOn, commit: replaced }),
      false,
    );
  }));

test("a range holds a merge when a commit in it merged another branch in", () =>
  environment(async ({ work }) => {
    git(work, "checkout", "-q", "-b", "task");
    const reviewed = await commitFile(work, "a.txt", "a\n");
    const publisher = createGitPublisher({
      secrets: () => [],
      repositoryPath: work,
    });
    const linear = await commitFile(work, "b.txt", "b\n");
    assert.equal(
      await publisher.hasMerge({ ancestor: reviewed, commit: linear }),
      false,
    );
    git(work, "checkout", "-q", "main");
    await commitFile(work, "main.txt", "m\n");
    git(work, "checkout", "-q", "task");
    git(work, "merge", "-q", "--no-edit", "main");
    const merged = git(work, "rev-parse", "HEAD");
    assert.equal(
      await publisher.hasMerge({ ancestor: reviewed, commit: merged }),
      true,
    );
  }));
