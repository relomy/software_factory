import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createGitPublisher } from "./publication.ts";
import { gitChildEnv } from "./git-env.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
export const ref = "refs/heads/factory/issue-8";
export async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "factory-validation-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  const repo = join(root, "run");
  createScratchRepo(remote, { bare: true });
  createScratchRepo(source);
  git(source, "commit", "--allow-empty", "-qm", "start");
  git(source, "remote", "add", "origin", remote);
  const startingCommit = git(source, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--no-hardlinks", source, repo);
  git(repo, "remote", "remove", "origin");
  const commitInRun = () => {
    git(
      repo,
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=Fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "candidate"
    );
    return git(repo, "rev-parse", "HEAD");
  };
  return {
    root,
    remote,
    source,
    repo,
    startingCommit,
    commitInRun,
    runRepository: { repositoryPath: repo, sourcePath: source },
    publisher: createGitPublisher({
      repositoryPath: source,
      repo: undefined,
      access: undefined,
      diagnosticsDirectory: undefined,
    }),
  };
}
