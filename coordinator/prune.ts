import { lstat, readdir, realpath, statfs } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { defaultStateDirectory } from "./state-directory.ts";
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
import {
  cacheHold,
  listNames,
  loadRecords,
  loadTaskRecords,
  recordSkipReason,
  retiredEnd,
} from "./prune-records.ts";
import type { Records, SavedRecord } from "./prune-records.ts";

export const PRUNE_USAGE =
  "Usage: node coordinator/cli.ts prune [--state-dir <path>] [--dry-run]";

const OWNER = "prune";
/** What no removal reaches, relative to a run directory: `.git` is also refused at any depth. */
export const KEEP_LIST = [
  "repository/.git",
  "diagnostics",
  "archive",
  "explore-evidence",
  "explore-drafts",
  "tmp",
  "xdg-runtime",
] as const;

/** The directory names prune treats as removable dependency or cache directories. */
export const DEPENDENCY_NAMES = new Set([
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

interface RunPlan {
  directory: string;
  skipped?: string;
  /** Skipped only because every record is a retry-eligible end: a retry starts a new run directory, so it keeps no cache. */
  retired?: boolean;
  /** The tasks whose records name this run directory. */
  tasks: string[];
  /** Dependency directories, then (for the last pruned run of a task) the task's cache. */
  paths: string[];
  /** Containing directory of each path, for the real-path check before removal. */
  containers: Map<string, string>;
  /** A cache path to the run directories of its task: the cache goes only when no removal in any of them failed. */
  cacheRuns: Map<string, string[]>;
}

// A condition git or the saved record shows: the run is not clean or its refs do not match. Anything else thrown while
// selecting a run (a filesystem error, a bug) is not that, and is reported as an error rather than as a dirty run.
class NotCleanError extends Error {}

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
async function removableByGit(root: string, subpath: string) {
  const ignored = await git(root, "check-ignore", "-q", "--", `./${subpath}`);
  if (ignored.code === 1) return false;
  if (ignored.code !== 0) throw new NotCleanError("git check-ignore failed");
  const tracked = await git(
    root,
    "--literal-pathspecs",
    "ls-files",
    "-z",
    "--",
    subpath,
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
        if (await removableByGit(root, relative(root, path))) {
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

// A `.venv` is an APFS clone of its task's cache, so the dependency directories and `cache/<task>` go together or not
// at all. While any run directory of a task is skipped, unless only as a retired end, the task's other runs are held back
// with its cache (repeated, as holding a run back can hold back the other tasks it names). Otherwise the cache goes with
// the last run that is pruned.
async function pairCaches(cacheRoot: string, plans: RunPlan[]) {
  const owners = new Map<string, RunPlan[]>();
  for (const plan of plans)
    for (const task of plan.tasks)
      owners.set(task, [...(owners.get(task) ?? []), plan]);
  const caches = new Map<string, string>();
  for (const task of owners.keys()) {
    const cache = join(cacheRoot, task);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Look at one cache directory at a time.
    if (await exists(cache)) caches.set(task, cache);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [task, runs] of owners) {
      const skipped = runs.find((plan) => plan.skipped && !plan.retired);
      if (!skipped || !caches.has(task)) continue;
      for (const plan of runs)
        if (!plan.skipped) {
          plan.skipped = `cache held: ${skipped.directory} skipped`;
          plan.paths = [];
          changed = true;
        }
    }
  }
  for (const [task, cache] of caches) {
    const runs = owners.get(task)!.filter((plan) => !plan.skipped);
    if (runs.length === 0) continue;
    const last = runs.reduce((a, b) => (a.directory < b.directory ? b : a));
    last.paths.push(cache);
    last.containers.set(cache, cacheRoot);
    last.cacheRuns.set(
      cache,
      runs.map((plan) => plan.directory),
    );
  }
}

const realOrSelf = async (path: string) =>
  (await realpathIfPresent(path)) ?? path;

// One plan for each run directory the records name, keyed by real path so a symlinked state directory plans it once; the
// first spelling is shown. Shared by `prune` and the end-of-run removal.
async function planRecordedRuns(runtime: string, records: Records) {
  const byDirectory = new Map<
    string,
    { directory: string; saved: SavedRecord[] }
  >();
  for (const saved of records.saved) {
    const path = saved.record.runRepository?.repositoryPath;
    if (typeof path !== "string") continue;
    const run = dirname(resolve(path));
    // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
    const key = await realOrSelf(run);
    const entry = byDirectory.get(key) ?? { directory: run, saved: [] };
    entry.saved.push(saved);
    byDirectory.set(key, entry);
  }
  const runtimeReal = await realpathIfPresent(runtime);
  const byRecord: RunPlan[] = [];
  for (const { directory: run, saved } of [...byDirectory.values()].sort(
    (a, b) => (a.directory < b.directory ? -1 : 1),
  )) {
    const plan: RunPlan = {
      directory: run,
      tasks: [...new Set(saved.map((item) => item.taskId))],
      paths: [],
      containers: new Map(),
      cacheRuns: new Map(),
    };
    byRecord.push(plan);
    // oxlint-disable-next-line eslint/no-await-in-loop -- One run or path at a time; nothing is retried.
    plan.skipped = await selectRun(runtimeReal, run, saved, plan);
    if (plan.skipped) {
      plan.retired = saved.every(({ record }) => retiredEnd(record));
      continue;
    }
    const held = plan.tasks
      .map((task) => cacheHold(task, records))
      .find((reason) => reason !== undefined);
    if (held) {
      plan.skipped = `cache held back: ${held}`;
      plan.paths = [];
    }
  }
  return { byRecord, named: new Set(byDirectory.keys()) };
}

async function planRuns(directory: string, records: Records) {
  const runtime = join(directory, "runtime");
  const cacheRoot = join(directory, "cache");
  const { byRecord, named } = await planRecordedRuns(runtime, records);
  const found = await Promise.all(
    (await listNames(runtime)).map(async (name) => ({
      name,
      path: await realOrSelf(join(runtime, name)),
    })),
  );
  const names = found
    .filter(({ path }) => !named.has(path))
    .map((item) => item.name);
  const plans: RunPlan[] = names.map((name) => ({
    directory: join(runtime, name),
    skipped: "no record",
    tasks: [],
    paths: [],
    containers: new Map(),
    cacheRuns: new Map(),
  }));
  plans.push(...byRecord);
  await pairCaches(cacheRoot, byRecord);
  for (const plan of byRecord)
    if (!plan.skipped && plan.paths.length === 0)
      plan.skipped = "nothing to remove";
  return plans.sort((a, b) => (a.directory < b.directory ? -1 : 1));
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

const keptPath = (path: string, runDirectory: string) =>
  path.split(sep).includes(".git") ||
  KEEP_LIST.some((kept) => contains(join(runDirectory, kept), path));

// Removes one plan's paths, in order, returning why each one that stayed did. A dependency failure keeps the task's
// cache (`failedRuns`), and an interrupt stops after the current path. Shared by `prune` and the end-of-run removal.
async function removePlanPaths(
  plan: RunPlan,
  remove: (path: string) => Promise<void>,
  failedRuns: Set<string>,
  signal: AbortSignal,
) {
  const failures: string[] = [];
  for (const path of plan.paths) {
    if (signal.aborted) {
      failedRuns.add(plan.directory);
      failures.push(`${path}: not removed, the prune was interrupted`);
      break;
    }
    const brokenRun = plan.cacheRuns
      .get(path)
      ?.find((run) => failedRuns.has(run));
    if (brokenRun !== undefined) {
      failures.push(
        `${path}: kept, a dependency removal in ${brokenRun} failed`,
      );
      continue;
    }
    try {
      if (keptPath(path, plan.directory))
        throw new Error("is on the keep-list");
      // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one path at a time; nothing is retried.
      await assertContained(path, plan.containers.get(path)!);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one path at a time; nothing is retried.
      await remove(path);
    } catch (error) {
      failedRuns.add(plan.directory);
      failures.push(`${path}: ${errorMessageText(error)}`);
    }
  }
  return failures;
}

/**
 * Removes the regenerable dependency output of one run that has just ended, and its task's cache, by `prune`'s rules:
 * the same selection (`planRecordedRuns`, `pairCaches`) and removal (`removePlanPaths`), from the task's own saved state
 * and archive, with no directory scan. A run `prune` would skip, or whose cache it would hold back, removes nothing; only
 * this run's paths go. A failed removal is logged to `stderr` and never thrown.
 */
export async function pruneFinishedRun({
  stateDirectory,
  taskId,
  state,
  remove = removeEntry,
  stderr = console.error,
}: {
  stateDirectory: string;
  taskId: string;
  state: SavedRecord["record"];
  remove?: (path: string) => Promise<void>;
  stderr?: (line: string) => void;
}) {
  try {
    const directory = resolve(stateDirectory);
    const path = state.runRepository?.repositoryPath;
    if (typeof path !== "string") return;
    const run = dirname(resolve(path));
    const { byRecord } = await planRecordedRuns(
      join(directory, "runtime"),
      await loadTaskRecords(directory, taskId, state),
    );
    const plan = byRecord.find((item) => item.directory === run);
    if (!plan || plan.skipped) return;
    await pairCaches(join(directory, "cache"), byRecord);
    if (plan.skipped) return;
    const failures = await removePlanPaths(
      plan,
      remove,
      new Set(),
      new AbortController().signal,
    );
    // A cache kept because a dependency removal failed is not a failure of its own: that failure is the line.
    for (const failure of failures.filter(
      (item) => !item.includes(": kept, a dependency removal"),
    ))
      stderr(`Could not remove ${failure.replace(/\n/gu, " ")}`);
  } catch (error) {
    stderr(
      `Could not remove run output of ${taskId}: ${errorMessageText(error)}`,
    );
  }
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
  // Run directories where a removal failed or was cut off: their task's cache stays with their dependency directories.
  const failedRuns = new Set<string>();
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
    const failures = dryRun
      ? []
      : // oxlint-disable-next-line eslint/no-await-in-loop -- One run at a time; nothing is retried.
        await removePlanPaths(plan, remove, failedRuns, signal);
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
