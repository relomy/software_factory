/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Shared fixture of the prune tests: a scratch state directory holding saved records, run repositories made through
// temporary git repositories, and fake dependency directories. No network, model or real state directory. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPENDENCY_NAMES, runPruneCommand } from "./prune.ts";
import {
  parseRecordedRunRepository,
  parseSavedRun,
} from "./saved-run-validation.ts";
import type { PruneDependencies } from "./prune.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

/** The end every fixture record carries unless a test sets another, and the clock a fixture `prune` reads. */
export const FIXTURE_END = "2026-12-21T10:00:00.000Z";
export const FIXTURE_NOW = "2026-12-21T11:00:00.000Z";

export interface PruneState {
  stateDirectory: string;
}

export async function withPruneState(
  body: (state: PruneState) => Promise<void>,
) {
  const stateDirectory = await realpath(
    await mkdtemp(join(tmpdir(), "factory-prune-")),
  );
  try {
    await body({ stateDirectory });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

export interface RunFixture {
  runDirectory: string;
  repository: string;
  worktree: string | undefined;
  head: string;
  record: Record<string, unknown>;
  recordPath: string;
}

export interface RunOptions {
  task: string;
  /** The run directory name under runtime/; defaults to the task id. */
  directory?: string;
  /** Saved under archive/<task>/<runId>.json instead of <task>.json. */
  archivedAs?: string;
  status?: string;
  /** Fields merged over the published human-review record. */
  record?:
    | Record<string, unknown>
    | ((head: string) => Record<string, unknown>);
  worktree?: boolean;
  /** Dependency directories to create in the repository and, when present, the worktree. */
  directories?: string[];
  /** Tracked files, as path to contents. */
  tracked?: Record<string, string>;
}

/** One run: its directory, a clean run repository with an optional worktree, fake dependency directories and its record. */
export async function addRun(
  state: PruneState,
  options: RunOptions,
): Promise<RunFixture> {
  const { task } = options;
  const runDirectory = join(
    state.stateDirectory,
    "runtime",
    options.directory ?? task,
  );
  const repository = join(runDirectory, "repository");
  await mkdir(runDirectory, { recursive: true });
  createScratchRepo(repository);
  await writeFile(
    join(repository, ".gitignore"),
    `${[...DEPENDENCY_NAMES].join("\n")}\n.sandcastle/\n`,
  );
  for (const [path, contents] of Object.entries(options.tracked ?? {})) {
    await mkdir(join(repository, path, ".."), { recursive: true });
    await writeFile(join(repository, path), contents);
  }
  git(repository, "add", "-A", "-f");
  git(repository, "commit", "-q", "-m", "start");
  const head = git(repository, "rev-parse", "HEAD");
  const taskRef = `refs/heads/factory/${task}`;
  git(repository, "update-ref", taskRef, head);
  let worktree: string | undefined;
  if (options.worktree) {
    worktree = join(repository, ".sandcastle", "worktrees", task);
    await mkdir(join(worktree, ".."), { recursive: true });
    git(repository, "worktree", "add", "-q", "--detach", worktree, head);
  }
  for (const name of options.directories ?? ["node_modules", ".venv"]) {
    for (const root of worktree ? [repository, worktree] : [repository]) {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(join(root, name, "file.txt"), `${name} contents\n`);
    }
  }
  // The record is built with the fields the engine's own parsers require, and checked through them, so the fixture
  // cannot drift from what `runTask` saves (saved-run-validation.ts). `publication` is the shape `publicationRecord` checks.
  const saved = {
    taskId: task,
    status: options.status ?? "human-review",
    currentHead: head,
    startingCommit: head,
    correctionCycles: 0,
    history: [],
    checkAttempts: [],
    events: [],
    reviewedHeads: [],
    runRepository: {
      status: "initialized",
      repositoryPath: repository,
      currentHead: head,
      startingCommit: head,
      taskRef,
    },
    publication: { pullRequest: { number: 7 }, commit: head },
    report: { status: "published" },
    finishedAt: FIXTURE_END,
  };
  parseSavedRun(saved, { taskId: task, origin: "loaded" });
  parseRecordedRunRepository(saved.runRepository);
  const record = {
    ...saved,
    ...(typeof options.record === "function"
      ? options.record(head)
      : options.record),
  };
  const recordPath = options.archivedAs
    ? join(state.stateDirectory, "archive", task, `${options.archivedAs}.json`)
    : join(state.stateDirectory, `${task}.json`);
  await mkdir(join(recordPath, ".."), { recursive: true });
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { runDirectory, repository, worktree, head, record, recordPath };
}

/** The task's cache directory with one fake uv archive file. */
export async function addCache(state: PruneState, task: string) {
  const directory = join(state.stateDirectory, "cache", task);
  await mkdir(join(directory, "archive-v0"), { recursive: true });
  await writeFile(join(directory, "archive-v0", "wheel.txt"), "cached wheel\n");
  return directory;
}

/** Everything under `root` as sorted `path kind detail` lines, to compare before and after. */
export async function snapshot(root: string, prefix = ""): Promise<string[]> {
  const lines: string[] = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const relative = join(prefix, name);
    const stats = await lstat(join(root, relative));
    if (stats.isSymbolicLink())
      lines.push(`${relative} link ${await readlink(join(root, relative))}`);
    else if (stats.isDirectory()) {
      lines.push(`${relative} dir`);
      lines.push(...(await snapshot(root, relative)));
    } else lines.push(`${relative} file ${stats.size}`);
  }
  return lines;
}

/** Whether the path exists, a symlink counted and never followed. */
export const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

export async function linkOutside(path: string, target: string) {
  await symlink(target, path);
}

/** Runs the prune command capturing its lines and exit code. */
export async function prune(
  state: PruneState,
  args: string[] = [],
  dependencies: PruneDependencies = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = await runPruneCommand(
    ["--state-dir", state.stateDirectory, ...args],
    {
      now: () => new Date(FIXTURE_NOW),
      ...dependencies,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  );
  return {
    exitCode,
    out,
    err,
    text: out.join("\n"),
    errorText: err.join("\n"),
  };
}
