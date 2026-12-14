import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

test("createScratchRepo creates its repository at the given path even when GIT_DIR is inherited", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-git-repo-"));
  const savedGitDir = process.env.GIT_DIR;
  const decoy = join(root, "decoy.git");
  try {
    process.env.GIT_DIR = decoy;
    const path = join(root, "repository");

    assert.equal(createScratchRepo(path), path);
    assert.equal(existsSync(join(path, ".git")), true);
    assert.equal(existsSync(decoy), false);
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("git runs in the given repository even when GIT_DIR is inherited", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "scratch-git-repo-")));
  const savedGitDir = process.env.GIT_DIR;
  try {
    const repository = createScratchRepo(join(root, "repository"));
    const decoy = createScratchRepo(join(root, "decoy"));
    process.env.GIT_DIR = join(decoy, ".git");

    assert.equal(
      git(repository, "rev-parse", "--absolute-git-dir"),
      join(repository, ".git"),
    );
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("git reports git's stderr in the error of a failed command", () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-git-repo-"));
  try {
    const repository = createScratchRepo(join(root, "repository"));

    assert.throws(
      () => git(repository, "rev-parse", "--verify", "missing-ref"),
      /fatal: Needed a single revision/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
