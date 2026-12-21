import { lstat, readdir, readFile, realpath, statfs } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultStateDirectory } from "./engine.ts";
import { errorMessageText } from "./error-output.ts";
import { hostGit } from "./host-git.ts";
import { acquireLease, releaseLease } from "./lease.ts";
import { isMissing } from "./missing-file.ts";
import {
  allocatedBytes,
  assertContained,
  contains,
  removeEntry,
} from "./prune-storage.ts";
import { recordKind } from "./execution-run.ts";
import type { ExecutionRecord } from "./execution-run.ts";
import {
  classifyRecovery,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import type { RecoveryState } from "./recovery-classification.ts";
import { readRunOutcome } from "./run-outcome-read.ts";
import type { RecordedRunRepository } from "./saved-run-validation.ts";

export const PRUNE_USAGE =
  "Usage: node coordinator/cli.ts prune [--state-dir <path>] [--dry-run]";

const OWNER = "prune";
const DEPENDENCY_NAMES = new Set([
  "node_modules",
  ".venv",
  "__pycache__",
  "dist",
  ".pytest_cache",
  ".ruff_cache",
]);

/** The free space of a filesystem, as `fs.statfs` reports it. */
interface FreeSpace {
  bavail: number | bigint;
  bsize: number | bigint;
}

export interface PruneDependencies {
  stateDirectory?: string;
  dryRun?: boolean;
  /** Reads the free space of the filesystem holding a path; tests inject it. */
  statfs?: (path: string) => Promise<FreeSpace>;
  /** Removes one already-checked path; a symlink is unlinked, never followed. Tests inject a failing one. */
  remove?: (path: string) => Promise<void>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

// A saved record of one task, current or archived. The files are the engine's own saves: `<task>.json` is written by
// `runTask` (`statePath`, engine.ts) and `archive/<task>/<runId>.json` by the retry archive (`archivePath`,
// retry-archive.ts); the task id is the file name, as there. The fields read are the ones the writer's types name:
// `RecoveryState` (recovery-classification.ts: status, publication, cleanupError, publicationNeedsAttention, the head),
// `ExecutionRecord` (execution-run.ts: kind) and `RecordedRunRepository` (saved-run-validation.ts: repositoryPath,
// taskRef). A saved file is still untrusted input, so every field is checked where it is used.
interface SavedRecord {
  taskId: string;
  record: RecoveryState &
    ExecutionRecord & { runRepository?: Partial<RecordedRunRepository> };
}

// What the records say about a state directory: every readable record, and the tasks with a record that is not.
interface Records {
  saved: SavedRecord[];
  unreadableTasks: Set<string>;
}

interface RunPlan {
  directory: string;
  skipped?: string;
  /** Dependency directories, then (for the task's first selected run) the cache. */
  paths: string[];
  /** Containing directory of each path, for the real-path check before removal. */
  containers: Map<string, string>;
}

// A condition git or the saved record shows: the run is not clean or its refs do not match. Anything else thrown while
// selecting a run (a filesystem error, a bug) is not that, and is reported as an error rather than as a dirty run.
class NotCleanError extends Error {}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function listNames(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return [];
    throw error;
  }
}

// Reads every record of the layout above; a file that is not a JSON object marks its task unreadable instead.
async function loadRecords(stateDirectory: string): Promise<Records> {
  const saved: SavedRecord[] = [];
  const unreadableTasks = new Set<string>();
  const read = async (path: string, taskId: string) => {
    try {
      const record = await readJson(path);
      if (typeof record !== "object" || record === null)
        throw new Error("not an object");
      saved.push({ taskId, record });
    } catch {
      unreadableTasks.add(taskId);
    }
  };
  for (const name of await listNames(stateDirectory))
    if (name.endsWith(".json"))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read one record at a time.
      await read(join(stateDirectory, name), name.slice(0, -5));
  const archive = join(stateDirectory, "archive");
  for (const task of await listNames(archive))
    for (const name of await listNames(join(archive, task)))
      if (name.endsWith(".json"))
        // oxlint-disable-next-line eslint/no-await-in-loop -- Read one record at a time.
        await read(join(archive, task, name), task);
  return { saved, unreadableTasks };
}

// A record that may still resume or recover, so its task's cache stays.
function cacheHoldReason(record: SavedRecord["record"]): string | undefined {
  if (record.cleanupError) return "a record holds a cleanup error";
  const outcome = readRunOutcome(record);
  if (outcome.status === "running" || outcome.status === "checks-failed")
    return `a record is ${outcome.status}`;
  if (classifyRecovery(record).interrupted)
    return "a record is interrupted and resumable at checks";
  if (publicationRecoveryProblem(record) === undefined)
    return "a record has unfinished publication recovery";
  return undefined;
}

// The first reason a record's run is not settled, published and eligible; its git state is judged separately.
function recordSkipReason(record: SavedRecord["record"]): string | undefined {
  if (recordKind(record) === "explore")
    return "unpublished (Explore execution)";
  const outcome = readRunOutcome(record);
  switch (outcome.status) {
    case "human-review":
    case "published":
      break;
    case "unrecognized":
      return "unrecognized status";
    case "legacy":
      return `status ${outcome.was}`;
    default:
      return `status ${outcome.status}`;
  }
  if (outcome.status === "human-review") {
    if (publicationRecoveryProblem(record) === undefined)
      return "publication recovery is eligible";
    if (record.publicationNeedsAttention) return "publication needs attention";
  }
  if (record.cleanupError) return "cleanup error";
  const publication = record.publication;
  if (
    !publication?.pullRequest ||
    publication.commit !== record.runRepository?.currentHead
  )
    return "unpublished";
  return undefined;
}

// Host git through the shared `hostGit` machinery, without optional locks and without the fsmonitor, so reading a
// run repository's status changes nothing in it. Git's own exit code is data here (`check-ignore` exits 1 for "not
// ignored"); a failure to run git at all throws.
async function git(cwd: string, ...args: string[]) {
  try {
    const stdout = hostGit(
      cwd,
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      ...args,
    );
    return { code: 0, stdout };
  } catch (error) {
    const { status, stdout } = error as { status?: unknown; stdout?: unknown };
    if (typeof status === "number")
      return { code: status, stdout: typeof stdout === "string" ? stdout : "" };
    throw error;
  }
}

// Whether `lstat` finds the path itself, a symlink included and never followed. Only a missing path is false; any other
// failure (EACCES, ELOOP) is a real error, so a path git or the filesystem hides is never taken for absent.
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error, { notADirectory: true })) return false;
      throw error;
    },
  );

// The real path, or undefined when the path is missing; any other failure (EACCES, ELOOP) is a real error.
async function realpathIfPresent(path: string) {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return undefined;
    throw error;
  }
}

// Every worktree of the run repository, itself included, inside the run directory.
async function worktreeRoots(runDirectory: string, repository: string) {
  const listed = await git(repository, "worktree", "list", "--porcelain");
  if (listed.code !== 0) throw new NotCleanError("git worktree list failed");
  const roots = new Set<string>();
  for (const line of listed.stdout.split("\n"))
    if (line.startsWith("worktree ")) {
      const listedPath = line.slice("worktree ".length);
      // oxlint-disable-next-line eslint/no-await-in-loop -- One worktree at a time.
      const root = await realpathIfPresent(listedPath);
      if (root === undefined)
        throw new NotCleanError(`worktree ${listedPath} is missing`);
      if (!contains(runDirectory, root))
        throw new NotCleanError(
          `worktree ${root} is outside the run directory`,
        );
      roots.add(root);
    }
  return [...roots];
}

// Throws when git cannot show that every checkout is clean and the task ref still names the recorded head.
async function assertClean(
  roots: string[],
  repository: string,
  taskRef: unknown,
  head: unknown,
) {
  for (const root of roots) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
    const status = await git(root, "status", "--porcelain");
    if (status.code !== 0 || status.stdout !== "")
      throw new NotCleanError(`${root} is not clean`);
  }
  if (typeof taskRef !== "string" || !taskRef.startsWith("refs/"))
    throw new NotCleanError("the task ref is not recorded");
  const ref = await git(repository, "rev-parse", "--verify", taskRef);
  if (ref.code !== 0 || ref.stdout.trim() !== head)
    throw new NotCleanError("the task ref does not point at the recorded head");
}

// A listed name is removable only when git ignores it and tracks nothing beneath it. The path is given to git as a
// literal: `./` keeps a name like `:(top)q` from being read as pathspec magic by `check-ignore`, which has no literal mode.
async function removableByGit(root: string, relative: string) {
  const ignored = await git(root, "check-ignore", "-q", "--", `./${relative}`);
  if (ignored.code === 1) return false;
  if (ignored.code !== 0) throw new NotCleanError("git check-ignore failed");
  const tracked = await git(
    root,
    "--literal-pathspecs",
    "ls-files",
    "-z",
    "--",
    relative,
  );
  if (tracked.code !== 0) throw new NotCleanError("git ls-files failed");
  return tracked.stdout === "";
}

async function findDependencyDirectories(
  root: string,
  otherRoots: Set<string>,
) {
  const found: string[] = [];
  const walk = async (directory: string) => {
    const entries: Dirent[] = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      const isLink = entry.isSymbolicLink();
      if (DEPENDENCY_NAMES.has(entry.name) && (isLink || entry.isDirectory())) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- One git process at a time.
        if (await removableByGit(root, path.slice(root.length + 1))) {
          found.push(path);
          continue;
        }
      }
      if (entry.isDirectory() && !otherRoots.has(path))
        // oxlint-disable-next-line eslint/no-await-in-loop -- Walk one directory at a time.
        await walk(path);
    }
  };
  await walk(root);
  return found;
}

const bytesText = (bytes: number) => `${bytes} bytes`;
const freeBytes = (space: FreeSpace) =>
  Number(space.bavail) * Number(space.bsize);

async function pruneRuns({
  stateDirectory = defaultStateDirectory(),
  dryRun = false,
  statfs: readFreeSpace = statfs,
  remove = removeEntry,
  stdout = console.log,
  stderr = console.error,
}: PruneDependencies = {}) {
  const directory = resolve(stateDirectory);
  let lock;
  try {
    lock = await acquireLease(directory, OWNER);
  } catch (error) {
    stderr(
      isMissing(error)
        ? `State directory ${directory} does not exist`
        : `Prune refused, nothing removed: ${errorMessageText(error)}`,
    );
    return 1;
  }
  // An interrupt stops the work after the current path and still releases the lease, as `run` does for its own.
  const controller = new AbortController();
  const onInterrupt = () =>
    controller.abort(new Error("Prune interrupted by SIGINT"));
  const onTerminate = () =>
    controller.abort(new Error("Prune interrupted by SIGTERM"));
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  try {
    return await pruneLocked(
      directory,
      dryRun,
      readFreeSpace,
      remove,
      stdout,
      stderr,
      controller.signal,
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    await releaseLease(lock, OWNER);
  }
}

async function planRuns(directory: string, records: Records) {
  const runtime = join(directory, "runtime");
  const cacheRoot = join(directory, "cache");
  // Keyed by real path, so records that spell one run directory differently (a symlinked state directory) plan it once.
  // The first spelling is the one shown.
  const real = async (path: string) => (await realpathIfPresent(path)) ?? path;
  const byDirectory = new Map<
    string,
    { directory: string; saved: SavedRecord[] }
  >();
  for (const saved of records.saved) {
    const path = saved.record.runRepository?.repositoryPath;
    if (typeof path !== "string") continue;
    const run = dirname(resolve(path));
    // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
    const key = await real(run);
    const entry = byDirectory.get(key) ?? { directory: run, saved: [] };
    entry.saved.push(saved);
    byDirectory.set(key, entry);
  }
  const named = new Set(byDirectory.keys());
  const found = await Promise.all(
    (await listNames(runtime)).map(async (name) => ({
      name,
      path: await real(join(runtime, name)),
    })),
  );
  const names = found
    .filter(({ path }) => !named.has(path))
    .map((item) => item.name);
  const runtimeReal = await realpathIfPresent(runtime);
  const plans: RunPlan[] = names.map((name) => ({
    directory: join(runtime, name),
    skipped: "no record",
    paths: [],
    containers: new Map(),
  }));
  const cacheTaken = new Set<string>();
  for (const { directory: run, saved } of [...byDirectory.values()].sort(
    (a, b) => (a.directory < b.directory ? -1 : 1),
  )) {
    const plan: RunPlan = { directory: run, paths: [], containers: new Map() };
    plans.push(plan);
    // oxlint-disable-next-line eslint/no-await-in-loop -- One run or path at a time; nothing is retried.
    plan.skipped = await selectRun(runtimeReal, run, saved, plan);
    if (plan.skipped) continue;
    const tasks = [...new Set(saved.map((item) => item.taskId))];
    const held = tasks
      .map((task) => cacheHold(task, records))
      .find((reason) => reason !== undefined);
    if (held) {
      plan.skipped = `cache held back: ${held}`;
      plan.paths = [];
      continue;
    }
    for (const task of tasks) {
      const cache = join(cacheRoot, task);
      if (cacheTaken.has(cache)) continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Look at one cache directory at a time.
      if (await exists(cache)) {
        cacheTaken.add(cache);
        plan.paths.push(cache);
        plan.containers.set(cache, cacheRoot);
      }
    }
    if (plan.paths.length === 0) plan.skipped = "nothing to remove";
  }
  return plans.sort((a, b) => (a.directory < b.directory ? -1 : 1));
}

function cacheHold(task: string, records: Records) {
  if (records.unreadableTasks.has(task))
    return `a record of ${task} cannot be read`;
  for (const saved of records.saved)
    if (saved.taskId === task) {
      const reason = cacheHoldReason(saved.record);
      if (reason) return `${task}: ${reason}`;
    }
  return undefined;
}

// Chooses one run directory's dependency directories into `plan.paths`; returns why the run is skipped, if it is.
async function selectRun(
  runtimeReal: string | undefined,
  run: string,
  saved: SavedRecord[],
  plan: RunPlan,
): Promise<string | undefined> {
  for (const { record } of saved) {
    const reason = recordSkipReason(record);
    if (reason) return reason;
  }
  let runReal: string;
  try {
    runReal = await realpath(run);
  } catch (error) {
    if (isMissing(error)) return "run directory missing";
    throw error;
  }
  if (runtimeReal === undefined || dirname(runReal) !== runtimeReal)
    return "run directory is outside runtime";
  const repository = join(runReal, "repository");
  try {
    const roots = await worktreeRoots(runReal, repository);
    for (const { record: other } of saved)
      // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
      await assertClean(
        roots,
        repository,
        other.runRepository?.taskRef,
        other.runRepository?.currentHead,
      );
    for (const root of roots) {
      const others = new Set(roots.filter((item) => item !== root));
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      for (const path of await findDependencyDirectories(root, others)) {
        plan.paths.push(path);
        plan.containers.set(path, runReal);
      }
    }
  } catch (error) {
    plan.paths = [];
    const message = errorMessageText(error);
    return error instanceof NotCleanError
      ? `dirty (${message})`
      : `error: ${message}`;
  }
  return undefined;
}

async function pruneLocked(
  directory: string,
  dryRun: boolean,
  readFreeSpace: (path: string) => Promise<FreeSpace>,
  remove: (path: string) => Promise<void>,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
  signal: AbortSignal,
) {
  const plans = await planRuns(directory, await loadRecords(directory));
  const seen = new Set<string>();
  let estimate = 0;
  for (const plan of plans)
    for (const path of plan.paths) {
      signal.throwIfAborted();
      // oxlint-disable-next-line eslint/no-await-in-loop -- Measure one path at a time.
      estimate += await allocatedBytes(path, seen);
    }
  const counts = { pruned: 0, skipped: 0, partly: 0 };
  const before = dryRun ? 0 : freeBytes(await readFreeSpace(directory));
  // After an interrupt the removals stop; the runs not yet reached are reported as skipped, and what was done is reported.
  const interrupted = () => !dryRun && signal.aborted;
  for (const plan of plans) {
    const reason = plan.skipped ?? (interrupted() ? "interrupted" : undefined);
    if (reason) {
      counts.skipped++;
      stdout(`${plan.directory} skipped: ${reason}`);
      continue;
    }
    const failures: string[] = [];
    if (!dryRun)
      for (const path of plan.paths) {
        if (signal.aborted) {
          failures.push(`${path}: not removed, the prune was interrupted`);
          break;
        }
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one path at a time; nothing is retried.
          await assertContained(path, plan.containers.get(path)!);
          // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one path at a time; nothing is retried.
          await remove(path);
        } catch (error) {
          failures.push(`${path}: ${errorMessageText(error)}`);
        }
      }
    let verb = "pruned";
    if (dryRun) verb = "would prune";
    else if (failures.length > 0) verb = "partly pruned";
    if (failures.length > 0) counts.partly++;
    else counts.pruned++;
    stdout(`${plan.directory} ${verb}`);
    for (const path of plan.paths) stdout(`  ${path}`);
    for (const failure of failures) stdout(`  failed: ${failure}`);
  }
  if (interrupted()) stderr(errorMessageText(signal.reason));
  const done = dryRun ? "would prune" : "pruned";
  stdout(
    `runs: total ${plans.length}, ${done} ${counts.pruned}, partly pruned ${counts.partly}, skipped ${counts.skipped}`,
  );
  if (dryRun)
    stdout(
      `would free at most ${bytesText(estimate)} (allocated bytes of the dependency directories and cache, an upper bound: shared APFS extents cannot be seen from userspace)`,
    );
  else {
    const freed = freeBytes(await readFreeSpace(directory)) - before;
    stdout(
      `freed ${bytesText(freed)} (measured: filesystem free space before and after, may include other writers); dry-run estimate ${estimate} bytes`,
    );
  }
  return counts.partly > 0 || interrupted() ? 1 : 0;
}

export async function runPruneCommand(
  args: string[],
  dependencies: PruneDependencies = {},
) {
  const options: PruneDependencies = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run" && options.dryRun === undefined)
      options.dryRun = true;
    else if (
      arg === "--state-dir" &&
      options.stateDirectory === undefined &&
      args[i + 1] !== undefined &&
      !args[i + 1]!.startsWith("--")
    )
      options.stateDirectory = args[++i];
    else {
      (dependencies.stderr ?? console.error)(PRUNE_USAGE);
      return 2;
    }
  }
  try {
    return await pruneRuns({ ...dependencies, ...options });
  } catch (error) {
    (dependencies.stderr ?? console.error)(
      `Prune failed: ${errorMessageText(error)}`,
    );
    return 1;
  }
}
