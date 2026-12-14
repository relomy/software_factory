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

test("createScratchRepo gives each caller an independent repository with the same configuration", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "scratch-git-repo-")));
  try {
    const first = createScratchRepo(join(root, "first"));
    const second = createScratchRepo(join(root, "second"));
    const bare = createScratchRepo(join(root, "remote.git"), { bare: true });
    git(first, "config", "user.name", "Changed");
    git(first, "commit", "-q", "--allow-empty", "-m", "first");

    for (const [key, value] of [
      ["maintenance.auto", "false"],
      ["gc.auto", "0"],
      ["user.name", "Factory Test"],
      ["user.email", "factory@example.invalid"],
    ]) {
      assert.equal(git(second, "config", "--local", key ?? ""), value);
    }
    assert.equal(git(first, "config", "--local", "user.name"), "Changed");
    assert.equal(git(second, "config", "--local", "user.name"), "Factory Test");
    assert.equal(git(second, "symbolic-ref", "HEAD"), "refs/heads/main");
    assert.throws(() => git(second, "rev-parse", "--verify", "HEAD"));
    assert.equal(git(bare, "rev-parse", "--is-bare-repository"), "true");
    assert.equal(git(bare, "config", "--local", "gc.auto"), "0");
    assert.equal(git(bare, "symbolic-ref", "HEAD"), "refs/heads/main");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
