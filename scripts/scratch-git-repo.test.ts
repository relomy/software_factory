import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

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
