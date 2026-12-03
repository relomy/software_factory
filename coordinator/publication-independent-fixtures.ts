import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { initializeRunRepository } from "./run-repository.mjs";
import { createGitPublisher } from "./publication.ts";
import { gitChildEnv } from "./git-env.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

// A source checkout whose origin is a disposable bare remote, and an independent run repository cloned from it.
export async function fixture(
  t: TestContext,
  { hook, ignore }: { hook?: string; ignore?: string } = {}
) {
  const root = await mkdtemp(join(tmpdir(), "factory-publish-independent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  createScratchRepo(remote, { bare: true });
  createScratchRepo(source);
  await writeFile(join(source, "f.txt"), "one\n");
  if (hook) {
    await mkdir(join(source, ".githooks"));
    await writeFile(join(source, ".githooks", "pre-push"), hook);
    await chmod(join(source, ".githooks", "pre-push"), 0o755);
    git(source, "config", "core.hooksPath", ".githooks");
  }
  if (ignore) await writeFile(join(source, ".gitignore"), `${ignore}\n`);
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  git(source, "remote", "add", "origin", remote);
  const startingCommit = git(source, "rev-parse", "HEAD");
  const runRepository = (await initializeRunRepository({
    sourcePath: source,
    startingCommit,
    runId: "run-1",
    taskId: "issue-8",
    taskRef: "refs/heads/factory-work",
    directory: join(root, "runtime"),
    git,
    record: async () => {},
  })) as { repositoryPath: string; sourcePath: string };
  const repo = runRepository.repositoryPath;
  git(repo, "config", "user.email", "factory@example.invalid");
  git(repo, "config", "user.name", "Factory Test");
  const commitInRun = async (text: string) => {
    await writeFile(join(repo, "f.txt"), text);
    git(repo, "commit", "-q", "-am", text.trim());
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/heads/factory-work", head);
    return head;
  };
  const sourceSnapshot = () => ({
    refs: git(source, "for-each-ref"),
    config: git(source, "config", "--list"),
    status: git(source, "status", "--porcelain"),
    objects: git(source, "count-objects", "-v"),
  });
  return {
    root,
    remote,
    source,
    startingCommit,
    runRepository,
    repo,
    commitInRun,
    sourceSnapshot,
    publisher: createGitPublisher({
      repositoryPath: source,
      diagnosticsDirectory: join(root, "diagnostics"),
    }),
  };
}

export const ref = "refs/heads/factory/issue-8";
