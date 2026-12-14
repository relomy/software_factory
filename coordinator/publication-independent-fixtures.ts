import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { initializeRunRepository } from "./run-repository.ts";
import { createGitPublisher } from "./publication.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  copySeed,
  seedDirectory,
} from "../scripts/test-support/seed-template.ts";

// A source checkout whose origin is a disposable bare remote, and an independent run repository cloned from it.
export async function fixture(
  t: TestContext,
  { hook, ignore }: { hook?: string; ignore?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "factory-publish-independent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  // The source checkout and its remote are the same for every test with the same hook and ignore file, so they are
  // built once per process and copied; only the source's origin URL names the seed, and the copy rewrites it.
  copySeed(
    await seedDirectory(JSON.stringify([hook, ignore]), async (directory) => {
      const seedRemote = join(directory, "remote.git");
      const seedSource = join(directory, "source");
      createScratchRepo(seedRemote, { bare: true });
      createScratchRepo(seedSource);
      await writeFile(join(seedSource, "f.txt"), "one\n");
      if (hook) {
        await mkdir(join(seedSource, ".githooks"));
        await writeFile(join(seedSource, ".githooks", "pre-push"), hook);
        await chmod(join(seedSource, ".githooks", "pre-push"), 0o755);
        git(seedSource, "config", "core.hooksPath", ".githooks");
      }
      if (ignore)
        await writeFile(join(seedSource, ".gitignore"), `${ignore}\n`);
      git(seedSource, "add", ".");
      git(seedSource, "commit", "-q", "-m", "one");
      git(seedSource, "remote", "add", "origin", seedRemote);
    }),
    root,
    ["source/.git/config"],
  );
  const startingCommit = git(source, "rev-parse", "HEAD");
  const runRepository = await initializeRunRepository({
    sourcePath: source,
    startingCommit,
    runId: "run-1",
    taskId: "issue-8",
    taskRef: "refs/heads/factory-work",
    directory: join(root, "runtime"),
    git,
    record: async () => {},
  });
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
      secrets: () => [],
      repositoryPath: source,
      diagnosticsDirectory: join(root, "diagnostics"),
    }),
  };
}

export const ref = "refs/heads/factory/issue-8";
