import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { copySeed, seedDirectory } from "./test-support/seed-template.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

test("seedDirectory builds a seed once per key and copySeed gives each caller an independent copy", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seed-template-")));
  try {
    let builds = 0;
    const build = (directory: string) => {
      builds += 1;
      const repo = createScratchRepo(join(directory, "repo"));
      writeFileSync(join(repo, "f.txt"), "one\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "one");
      git(repo, "remote", "add", "origin", join(directory, "remote.git"));
    };
    const seed = await seedDirectory("seed-template-test", build);
    assert.equal(await seedDirectory("seed-template-test", build), seed);
    assert.equal(builds, 1);

    copySeed(seed, join(root, "a"), ["repo/.git/config"]);
    copySeed(seed, join(root, "b"), ["repo/.git/config"]);
    assert.equal(
      git(join(root, "a/repo"), "remote", "get-url", "origin"),
      join(root, "a/remote.git"),
    );
    assert.equal(
      git(join(root, "b/repo"), "remote", "get-url", "origin"),
      join(root, "b/remote.git"),
    );
    git(join(root, "a/repo"), "commit", "-q", "--allow-empty", "-m", "two");
    assert.equal(git(join(root, "b/repo"), "rev-list", "--count", "HEAD"), "1");
    assert.equal(git(seed + "/repo", "rev-list", "--count", "HEAD"), "1");
    assert.equal(readFileSync(join(root, "b/repo/f.txt"), "utf8"), "one\n");
    assert.match(
      readFileSync(join(seed, "repo/.git/config"), "utf8"),
      new RegExp(seed),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
