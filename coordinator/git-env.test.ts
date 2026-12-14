import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gitChildEnv, REPOSITORY_ENV_VARS } from "./git-env.ts";
import { ensureLocalBranch } from "./host-git-tool.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const fixtureIdentity = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.invalid",
];

function gitWithFixtureIdentity(cwd: string, args: string[], options = {}) {
  return execFileSync("git", [...fixtureIdentity, ...args], {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    ...options,
  }).trim();
}

function repositoryState(gitDir: string) {
  return {
    refs: gitWithFixtureIdentity(gitDir, ["--git-dir", gitDir, "for-each-ref"]),
    head: gitWithFixtureIdentity(gitDir, [
      "--git-dir",
      gitDir,
      "symbolic-ref",
      "HEAD",
    ]),
  };
}

test("git children ignore inherited repository env pointing at a decoy repository", async () => {
  assert.ok(REPOSITORY_ENV_VARS.includes("GIT_DIR"));
  assert.ok(REPOSITORY_ENV_VARS.includes("GIT_INDEX_FILE"));

  const root = await mkdtemp(join(tmpdir(), "git-env-"));
  const savedEnv = Object.fromEntries(
    ["GIT_DIR", "GIT_INDEX_FILE"].map((name) => [name, process.env[name]]),
  );
  try {
    const repository = join(root, "repository");
    const decoy = join(root, "decoy");
    createScratchRepo(repository);
    gitWithFixtureIdentity(repository, [
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "real",
    ]);
    createScratchRepo(decoy);
    gitWithFixtureIdentity(decoy, [
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "decoy",
    ]);

    const head = gitWithFixtureIdentity(repository, ["rev-parse", "HEAD"]);
    const decoyGitDir = join(decoy, ".git");
    const decoyIndex = join(decoyGitDir, "index");
    const decoyBefore = repositoryState(decoyGitDir);
    const decoyIndexBefore = await readFile(decoyIndex);
    const decoyConfigBefore = await readFile(join(decoyGitDir, "config"));

    process.env.GIT_DIR = decoyGitDir;
    process.env.GIT_INDEX_FILE = decoyIndex;
    ensureLocalBranch("git", repository, "factory/env-check", head);

    assert.equal(
      gitWithFixtureIdentity(repository, [
        "rev-parse",
        "refs/heads/factory/env-check",
      ]),
      head,
    );
    assert.deepEqual(repositoryState(decoyGitDir), decoyBefore);
    assert.deepEqual(await readFile(decoyIndex), decoyIndexBefore);
    assert.deepEqual(
      await readFile(join(decoyGitDir, "config")),
      decoyConfigBefore,
    );
  } finally {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
