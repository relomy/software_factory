// Shared fixture of the `prune --clean-checkouts` tests: an old successful run, and one the factory's own setup code and
// Sandcastle make, with the layout of a real run. Scratch directories and temporary git repositories only. Not a test
// file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createBindMountSandboxProvider,
  createWorktree,
} from "@ai-hero/sandcastle";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { hostGit } from "./host-git.ts";
import { addRun, exists, prune } from "./prune-fixture.ts";
import type { PruneState, RunFixture, RunOptions } from "./prune-fixture.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { provisionSandboxHooks } from "./sandbox-hooks.ts";
import { ensureSandcastleIgnore } from "./sandcastle-ignore.ts";

export const NOW = new Date("2027-01-10T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
export const OLD = ago(5 * DAY + 60_000);
export const YOUNG = ago(5 * DAY - 60_000);
export const FLAG = "--clean-checkouts";
export const clock = { now: () => NOW };

/** Where the record of a cleaned checkout lies, outside `repository/`. */
export const markerOf = (run: { runDirectory: string }) =>
  join(run.runDirectory, "checkout-cleaned.json");

export const withFlag = (
  state: PruneState,
  extra: string[] = [],
  dependencies: Parameters<typeof prune>[2] = {},
) => prune(state, [FLAG, ...extra], { ...clock, ...dependencies });

/** A published run that ended more than 5 days ago, with a tracked file at each path of `tracked`. */
export const oldRun = async (
  state: PruneState,
  task = "t",
  extra: Partial<RunOptions> = {},
) => {
  const run = await addRun(state, {
    task,
    record: { finishedAt: OLD },
    directories: [],
    tracked: {
      "src/app.ts": "export const app = 1;\n",
      "README.md": "# app\n",
    },
    ...extra,
  });
  // What opening a sandbox leaves in every real run (`factoryRun` has Sandcastle write it).
  await writeFile(join(run.repository, ".git", "commondir"), "./\n");
  return run;
};

// A sandbox that runs nothing. Sandcastle writes its `.git` control files (`commondir` holding `./`, `config.worktree`)
// before it asks a bind-mount provider, Seatbelt included, to create one (`protectGitControlFiles`).
const idleSandbox = createBindMountSandboxProvider({
  name: "idle",
  create: async ({ worktreePath }) => ({
    worktreePath,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    copyFileIn: async () => {},
    copyFileOut: async () => {},
    close: async () => {},
  }),
});

export const file = (run: RunFixture, path: string) =>
  join(run.repository, path);

/** Writes `contents` to `path` of the run's repository, making its folders. */
export async function write(run: RunFixture, path: string, contents: string) {
  await mkdir(join(file(run, path), ".."), { recursive: true });
  await writeFile(file(run, path), contents);
}

/**
 * A published run with the layout of a real one: the repository `initializeRunRepository` makes from a source with
 * husky's generated hooks, the ignore file of Sandcastle's setup, and the task worktree and sandbox Sandcastle's
 * `createWorktree` opens, which a run with native execution keeps. A commit in the worktree leaves its `HEAD` ahead of
 * the main copy's detached one.
 */
export async function factoryRun(state: PruneState, task = "t") {
  const source = join(state.stateDirectory, "source");
  createScratchRepo(source);
  await mkdir(join(source, ".husky", "_"), { recursive: true });
  await writeFile(join(source, ".husky", "pre-commit"), "true\n");
  await writeFile(join(source, ".husky", "_", ".gitignore"), "*\n");
  const hook = join(source, ".husky", "_", "pre-commit");
  await writeFile(hook, "#!/bin/sh\ntrue\n");
  await chmod(hook, 0o755);
  await writeFile(join(source, ".gitignore"), "node_modules\n.env\n");
  await writeFile(join(source, "app.ts"), "export const app = 1;\n");
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "start");
  git(source, "config", "core.hooksPath", ".husky/_");
  const startingCommit = git(source, "rev-parse", "HEAD");
  const runDirectory = join(state.stateDirectory, "runtime", task);
  const branch = `factory/${task}`;
  const metadata = await initializeRunRepository({
    sourcePath: source,
    startingCommit,
    runId: task,
    taskId: task,
    taskRef: `refs/heads/${branch}`,
    directory: runDirectory,
    git: hostGit,
    record: () => {},
  });
  const repository = metadata.repositoryPath;
  await ensureSandcastleIgnore({ repositoryPath: repository, git: hostGit });
  const opened = await createWorktree({
    cwd: repository,
    branchStrategy: { type: "branch", branch, baseBranch: startingCommit },
  });
  const worktree = opened.worktreePath;
  await provisionSandboxHooks({
    sourcePath: repository,
    worktreePath: worktree,
    git: hostGit,
  });
  const sandbox = await opened.createSandbox({ sandbox: idleSandbox });
  await sandbox.close();
  await writeFile(join(worktree, "model.ts"), "export const model = 2;\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "model");
  const head = git(worktree, "rev-parse", "HEAD");
  // The source holds the published commit, as it does once the pull request is merged and fetched.
  git(source, "fetch", "-q", repository, branch);
  await Promise.all(
    ["diagnostics", "tmp", "xdg-runtime"].map((beside) =>
      mkdir(join(runDirectory, beside), { recursive: true }),
    ),
  );
  const recordPath = join(state.stateDirectory, `${task}.json`);
  const record = {
    taskId: task,
    status: "human-review",
    currentHead: head,
    startingCommit,
    correctionCycles: 0,
    history: [],
    checkAttempts: [],
    events: [],
    reviewedHeads: [],
    runRepository: {
      ...metadata,
      currentHead: head,
      taskWorkspace: worktree,
    },
    publication: { pullRequest: { number: 7 }, commit: head },
    report: { status: "published" },
    finishedAt: OLD,
  };
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return {
    runDirectory,
    repository,
    worktree,
    recordPath,
    record,
    metadata: record.runRepository,
  };
}

export type Run = Awaited<ReturnType<typeof factoryRun>>;

export const admin = (run: Run, name = "factory-t") =>
  join(run.repository, ".git", "worktrees", name);

export async function put(root: string, path: string, contents: string) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), contents);
}

export function commitAll(root: string, message: string) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

// A further worktree where Sandcastle puts them, on its own branch.
export function secondWorktree(run: Run) {
  const path = join(run.repository, ".sandcastle", "worktrees", "second");
  git(run.repository, "worktree", "add", "-q", "-b", "second", path);
  return path;
}

export const tracked = (root: string) =>
  git(root, "ls-tree", "-r", "--name-only", "HEAD")
    .split("\n")
    .filter((path) => !path.endsWith(".gitignore"));

export async function cleaned(state: PruneState) {
  const result = await withFlag(state);
  assert.equal(result.exitCode, 0, result.errorText || result.text);
  return result;
}

// Whether every tracked file of the copy is gone, or every one still there.
export async function assertFiles(
  root: string,
  present: boolean,
  message: string,
) {
  const paths = tracked(root);
  const found = await Promise.all(
    paths.map((path) => exists(join(root, path))),
  );
  for (const [index, path] of paths.entries())
    assert.equal(found[index], present, `${message}: ${path}`);
}
