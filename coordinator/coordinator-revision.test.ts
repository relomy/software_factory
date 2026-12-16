// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveCoordinatorRevision } from "./coordinator-revision.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

test("a clean checkout yields its HEAD SHA and coordinatorDirty false; a modified tracked file or an untracked file flips only the flag", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-revision-"));
  try {
    const repo = createScratchRepo(join(root, "repo"));
    git(repo, "commit", "--allow-empty", "-m", "first");
    const head = git(repo, "rev-parse", "HEAD");
    assert.deepEqual(resolveCoordinatorRevision(repo), {
      coordinatorCommit: head,
      coordinatorDirty: false,
    });
    await writeFile(join(repo, "tracked.txt"), "one\n");
    git(repo, "add", "tracked.txt");
    git(repo, "commit", "-m", "tracked");
    const trackedHead = git(repo, "rev-parse", "HEAD");
    assert.equal(resolveCoordinatorRevision(repo).coordinatorDirty, false);
    await writeFile(join(repo, "tracked.txt"), "two\n");
    assert.deepEqual(resolveCoordinatorRevision(repo), {
      coordinatorCommit: trackedHead,
      coordinatorDirty: true,
    });
    git(repo, "checkout", "--", "tracked.txt");
    await writeFile(join(repo, "uncommitted.txt"), "change\n");
    const revision = resolveCoordinatorRevision(repo);
    assert.deepEqual(revision, {
      coordinatorCommit: trackedHead,
      coordinatorDirty: true,
    });
    assert.equal(JSON.stringify(revision).includes(root), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a non-git directory, a failing git and a missing git yield unknown without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-revision-"));
  try {
    const unknown = { coordinatorCommit: "unknown", coordinatorDirty: null };
    assert.deepEqual(resolveCoordinatorRevision(root), unknown);
    assert.doesNotThrow(() =>
      resolveCoordinatorRevision(root, () => {
        throw new Error("not a repository");
      }),
    );
    assert.deepEqual(
      resolveCoordinatorRevision(root, () => {
        throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
      }),
      unknown,
    );
    assert.deepEqual(
      resolveCoordinatorRevision(root, () => ""),
      unknown,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
