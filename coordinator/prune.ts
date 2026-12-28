import { lstat, realpath, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { defaultStateDirectory } from "./state-directory.ts";
import { errorMessageText, oneLine } from "./error-output.ts";
import {
  acquireLease,
  LEASE_POLL_MS,
  PRUNE_LEASE_OWNER,
  releaseLease,
} from "./lease.ts";
import { isMissing } from "./missing-file.ts";
import {
  allocatedBytes,
  assertContained,
  keptPath,
  removeEntry,
} from "./prune-storage.ts";
import {
  cacheHold,
  dependencySkipReason,
  endedUnsuccessfully,
  listNames,
  loadRecords,
  loadTaskRecords,
  retiredEnd,
  temporaryOutputDue,
} from "./prune-records.ts";
import type { Records, SavedRecord } from "./prune-records.ts";
import { pruneInputs, tasksToPrune } from "./prune/inputs.ts";
import {
  assertClean,
  DEPENDENCY_NAMES,
  findDependencyDirectories,
  holdReasonText,
  holdRemedies,
  NotCleanError,
  realpathIfPresent,
  worktreeRoots,
} from "./prune/run-git.ts";
import type { Hold } from "./prune/run-git.ts";
import {
  isTemporaryOutput,
  temporaryOutput,
} from "./prune/temporary-output.ts";

export { DEPENDENCY_NAMES };

// Why a run with no dependency directory or cache to remove is skipped.
const NOTHING_TO_REMOVE = "nothing to remove";

export const PRUNE_USAGE =
  "Usage: node coordinator/cli.ts prune [--state-dir <path>] [--dry-run] [--wait <seconds>]";

/** The free space of a filesystem, as `fs.statfs` reports it. */
interface FreeSpace {
  bavail: number | bigint;
  bsize: number | bigint;
}

export interface PruneDependencies {
  stateDirectory?: string;
  dryRun?: boolean;
  /** How long to wait for a lease that is held before refusing, in seconds; none by default. */
  waitSeconds?: number;
  /** How often to look again while waiting, in milliseconds; tests inject a short one. */
  waitPollMs?: number;
  /** The clock the 5-day cutoff is counted against; tests inject it. */
  now?: () => Date;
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
  /** Why the run's dependency output is kept and what releases it; a run held by its task's cache gets the holder's. */
  holdReasons?: Hold[];
  /** Skipped only because every record is a retry-eligible end: a retry starts a new run directory, so it keeps no cache. Only at the end of a run: `prune` holds the cache of a young unsuccessful run. */
  retired?: boolean;
  /** A record of the run is an unsuccessful end, selected by age: its task's inputs folder stays. */
  unsuccessful?: boolean;
  /** `agent-*` and `check-*` entries of `tmp/` of an ended successful run, removed whatever `skipped` says. */
  temporary: string[];
  /** Why the temp-folder rule left the run alone, when that is worth telling. */
  temporarySkipped?: string;
  /** The tasks whose records name this run directory. */
  tasks: string[];
  /** Dependency directories, then (for the last pruned run of a task) the task's cache. */
  paths: string[];
  /** Containing directory of each path, for the real-path check before removal. */
  containers: Map<string, string>;
  /** A cache path to the run directories of its task: the cache goes only when no removal in any of them failed. */
  cacheRuns: Map<string, string[]>;
}

// Every path of a plan that is removed: dependency directories and the cache, then temp folders.
const removable = (plan: RunPlan) => [...plan.paths, ...plan.temporary];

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

const bytesText = (bytes: number) => `${bytes} bytes`;
const freeBytes = (space: FreeSpace) =>
  Number(space.bavail) * Number(space.bsize);

async function pruneRuns({
  stateDirectory = defaultStateDirectory(),
  dryRun = false,
  waitSeconds = 0,
  waitPollMs = LEASE_POLL_MS,
  now = () => new Date(),
  statfs: readFreeSpace = statfs,
  remove = removeEntry,
  stdout = console.log,
  stderr = console.error,
}: PruneDependencies = {}) {
  const directory = resolve(stateDirectory);
  let lock;
  try {
    lock = await acquireLease(directory, PRUNE_LEASE_OWNER, undefined, {
      limitMs: waitSeconds * 1000,
      pollMs: waitPollMs,
      // The interrupt handlers are installed only once the lease is held.
      signal: undefined,
    });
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
      now().getTime(),
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    await releaseLease(lock, PRUNE_LEASE_OWNER);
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
          // The directories that keep the other run are what keeps this one too.
          if (skipped.holdReasons) plan.holdReasons = skipped.holdReasons;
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
// first spelling is shown. Shared by `prune` and the end-of-run removal. `now` (a prune run) selects unsuccessful ends
// older than the cutoff and the temp folders of successful ones; without it (the end of a run) neither is.
async function planRecordedRuns(
  runtime: string,
  records: Records,
  now?: number,
) {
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
      temporary: [],
      paths: [],
      containers: new Map(),
      cacheRuns: new Map(),
    };
    byRecord.push(plan);
    // oxlint-disable-next-line eslint/no-await-in-loop -- One run or path at a time; nothing is retried.
    plan.skipped = await selectRun(runtimeReal, run, saved, plan, now);
    if (now !== undefined) {
      plan.unsuccessful = endedUnsuccessfully(saved);
      // oxlint-disable-next-line eslint/no-await-in-loop -- One run at a time.
      await planTemporary(plan, runtimeReal, saved, now);
    }
    if (plan.skipped) {
      plan.retired = now === undefined && saved.every(retiredEnd);
      continue;
    }
    const held = plan.tasks
      .map((task) => cacheHold(task, records, now))
      .find((reason) => reason !== undefined);
    if (held) {
      plan.skipped = `cache held back: ${held}`;
      plan.paths = [];
    }
  }
  return { byRecord, named: new Set(byDirectory.keys()) };
}

// Lists the `agent-*` and `check-*` entries of `tmp/` when every record of the run is a successful end older than the cutoff.
async function planTemporary(
  plan: RunPlan,
  runtimeReal: string | undefined,
  saved: SavedRecord[],
  now: number,
) {
  const { due, skipped } = temporaryOutputDue(saved, now);
  plan.temporarySkipped = skipped;
  if (!due) return;
  const { paths, container } = await temporaryOutput(
    plan.directory,
    runtimeReal,
  );
  for (const path of paths) {
    plan.temporary.push(path);
    plan.containers.set(path, container);
  }
}

async function planRuns(directory: string, records: Records, now: number) {
  const runtime = join(directory, "runtime");
  const cacheRoot = join(directory, "cache");
  const { byRecord, named } = await planRecordedRuns(runtime, records, now);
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
    temporary: [],
    paths: [],
    containers: new Map(),
    cacheRuns: new Map(),
  }));
  plans.push(...byRecord);
  await pairCaches(cacheRoot, byRecord);
  // An unsuccessful run's task keeps its inputs folder: only its dependency output and cache go.
  const prunedTasks = tasksToPrune(
    byRecord.map((plan) => ({
      tasks: plan.tasks,
      skipped: plan.skipped ?? (plan.unsuccessful ? "unsuccessful" : undefined),
    })),
  );
  for (const plan of byRecord)
    if (!plan.skipped && plan.paths.length === 0)
      plan.skipped = NOTHING_TO_REMOVE;
  return {
    plans: plans.sort((a, b) => (a.directory < b.directory ? -1 : 1)),
    prunedTasks,
  };
}

// Chooses one run directory's dependency directories into `plan.paths`; returns why the run is skipped, if it is.
async function selectRun(
  runtimeReal: string | undefined,
  run: string,
  saved: SavedRecord[],
  plan: RunPlan,
  now?: number,
): Promise<string | undefined> {
  const skipped = dependencySkipReason(saved, now);
  if (skipped) return skipped;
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
    // An unsuccessful run's uncommitted work and moved task ref do not skip it: only ignored paths with nothing tracked
    // beneath go (`removableByGit`), so modified and untracked files stay.
    if (!endedUnsuccessfully(saved))
      for (const { record: other } of saved)
        // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
        await assertClean(
          roots,
          repository,
          other.runRepository?.taskRef,
          other.runRepository?.currentHead,
        );
    const holds: Hold[] = [];
    for (const root of roots) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      const directories = await findDependencyDirectories(root);
      holds.push(...directories.held);
      const { found } = directories;
      // A worktree left under a kept folder such as `tmp/` is passed over: the keep list would refuse its removal.
      for (const path of found.filter((item) => !keptPath(item, runReal))) {
        plan.paths.push(path);
        plan.containers.set(path, runReal);
      }
    }
    // The dependency directories and the task's cache go together, so one that stays keeps them all.
    if (holds.length > 0) {
      plan.paths = [];
      plan.holdReasons = holds;
      return holdReasonText(holds);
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

// Removes one plan's paths, in order, returning why each one that stayed did. A dependency failure keeps the task's
// cache (`failedRuns`), and an interrupt stops after the current path. Shared by `prune` and the end-of-run removal.
async function removePlanPaths(
  plan: RunPlan,
  remove: (path: string) => Promise<void>,
  failedRuns: Set<string>,
  signal: AbortSignal,
) {
  const failures: string[] = [];
  for (const path of removable(plan)) {
    if (signal.aborted) {
      failedRuns.add(plan.directory);
      failures.push(`${path}: not removed, the prune was interrupted`);
      break;
    }
    const temporary = plan.temporary.includes(path);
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
      if (temporary ? !isTemporaryOutput(path) : keptPath(path, plan.directory))
        throw new Error("is on the keep-list");
      // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one path at a time; nothing is retried.
      await assertContained(path, plan.containers.get(path)!);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Remove one path at a time; nothing is retried.
      await remove(path);
    } catch (error) {
      // A temp folder that stays is no reason to keep the task's cache, which only its dependency directories pair with.
      if (!temporary) failedRuns.add(plan.directory);
      failures.push(`${path}: ${errorMessageText(error)}`);
    }
  }
  return failures;
}

/**
 * Removes the regenerable dependency output of one run that has just ended, and its task's cache, by `prune`'s rules:
 * the same selection (`planRecordedRuns`, `pairCaches`) and removal (`removePlanPaths`), from the task's own saved state
 * and archive, with no directory scan. A run `prune` would skip, or whose cache it would hold back, removes nothing; only
 * this run's paths go. A failed removal is logged to `stderr` and never thrown. A run kept for such a directory
 * (its own or its task's) logs `Kept run output of ...`.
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
  const log = oneLine(stderr);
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
    if (!plan) return;
    if (!plan.skipped) await pairCaches(join(directory, "cache"), byRecord);
    if (plan.skipped) {
      if (plan.holdReasons)
        log(
          `Kept run output of ${run}: ${holdReasonText(plan.holdReasons)}. To release it: ${holdRemedies(plan.holdReasons)} (see the coordinator README, "What is removed").`,
        );
      return;
    }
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
      log(`Could not remove ${failure}`);
  } catch (error) {
    log(`Could not remove run output of ${taskId}: ${errorMessageText(error)}`);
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
  now: number,
) {
  const records = await loadRecords(directory);
  const { plans, prunedTasks } = await planRuns(directory, records, now);
  const seen = new Set<string>();
  let estimate = 0;
  for (const plan of plans)
    for (const path of removable(plan)) {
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
    if (plan.temporarySkipped)
      stdout(`${plan.directory} tmp skipped: ${plan.temporarySkipped}`);
    // Temp folders can go while the dependency output stays, and why it stays is still to be told.
    if (
      plan.temporary.length > 0 &&
      plan.skipped &&
      plan.skipped !== NOTHING_TO_REMOVE
    )
      stdout(
        `${plan.directory} dependency directories skipped: ${plan.skipped}`,
      );
    // A run whose dependency output stays can still have temp folders to remove.
    const skipped = plan.temporary.length === 0 ? plan.skipped : undefined;
    const reason = skipped ?? (interrupted() ? "interrupted" : undefined);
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
    for (const path of removable(plan)) stdout(`  ${path}`);
    for (const failure of failures) stdout(`  failed: ${failure}`);
  }
  counts.partly += await pruneInputs(directory, records, prunedTasks, {
    dryRun,
    stopped: interrupted,
    remove,
    stdout,
  });
  if (interrupted()) stderr(errorMessageText(signal.reason));
  const done = dryRun ? "would prune" : "pruned";
  stdout(
    `runs: total ${plans.length}, ${done} ${counts.pruned}, partly pruned ${counts.partly}, skipped ${counts.skipped}`,
  );
  if (dryRun)
    stdout(
      `would free about ${bytesText(estimate)} (allocated bytes of the dependency directories and cache, approximate: shared APFS extents cannot be seen from userspace, and a directory that cannot be read adds nothing)`,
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
  const stderr = oneLine(dependencies.stderr ?? console.error);
  const stdout = oneLine(dependencies.stdout ?? console.log);
  const options: PruneDependencies = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run" && options.dryRun === undefined)
      options.dryRun = true;
    else if (
      arg === "--wait" &&
      options.waitSeconds === undefined &&
      /^[1-9]\d{0,6}$/u.test(args[i + 1] ?? "")
    )
      options.waitSeconds = Number(args[++i]);
    else if (
      arg === "--state-dir" &&
      options.stateDirectory === undefined &&
      args[i + 1] !== undefined &&
      !args[i + 1]!.startsWith("--")
    )
      options.stateDirectory = args[++i];
    else {
      stderr(PRUNE_USAGE);
      return 2;
    }
  }
  try {
    return await pruneRuns({ ...dependencies, ...options, stdout, stderr });
  } catch (error) {
    stderr(`Prune failed: ${errorMessageText(error)}`);
    return 1;
  }
}
