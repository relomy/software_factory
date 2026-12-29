// Shared fixture of the `prune --clean-checkouts` tests: an old successful run, and one whose run repository the
// factory's own setup code makes. Scratch directories and temporary git repositories only. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import { hostGit } from "./host-git.ts";
import { addRun, prune } from "./prune-fixture.ts";
import type { PruneState, RunFixture, RunOptions } from "./prune-fixture.ts";
import { initializeRunRepository } from "./run-repository.ts";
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
export const oldRun = (
  state: PruneState,
  task = "t",
  extra: Partial<RunOptions> = {},
) =>
  addRun(state, {
    task,
    record: { finishedAt: OLD },
    directories: [],
    tracked: {
      "src/app.ts": "export const app = 1;\n",
      "README.md": "# app\n",
    },
    ...extra,
  });

export const file = (run: RunFixture, path: string) =>
  join(run.repository, path);

/** Writes `contents` to `path` of the run's repository, making its folders. */
export async function write(run: RunFixture, path: string, contents: string) {
  await mkdir(join(file(run, path), ".."), { recursive: true });
  await writeFile(file(run, path), contents);
}

/**
 * A published run whose repository `initializeRunRepository` makes from a source with husky's generated hooks, with the
 * ignore file Sandcastle's setup adds: the checkout a real run leaves behind.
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
  const metadata = await initializeRunRepository({
    sourcePath: source,
    startingCommit,
    runId: task,
    taskId: task,
    taskRef: `refs/heads/factory/${task}`,
    directory: runDirectory,
    git: hostGit,
    record: () => {},
  });
  await ensureSandcastleIgnore({
    repositoryPath: metadata.repositoryPath,
    git: hostGit,
  });
  const recordPath = join(state.stateDirectory, `${task}.json`);
  const record = {
    taskId: task,
    status: "human-review",
    currentHead: startingCommit,
    startingCommit,
    correctionCycles: 0,
    history: [],
    checkAttempts: [],
    events: [],
    reviewedHeads: [],
    runRepository: metadata,
    publication: { pullRequest: { number: 7 }, commit: startingCommit },
    report: { status: "published" },
    finishedAt: OLD,
  };
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { runDirectory, repository: metadata.repositoryPath, metadata };
}
