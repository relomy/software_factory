// Which dependency directories of one run directory `prune` removes, and why a run is skipped. Private to `prune.ts`.
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cleanedWorktrees, isCleanedCheckout } from "../cleaned-checkout.ts";
import { errorMessageText } from "../error-output.ts";
import { isMissing } from "../missing-file.ts";
import {
  cacheHold,
  dependencySkipReason,
  endedUnsuccessfully,
} from "../prune-records.ts";
import type { Records, SavedRecord } from "../prune-records.ts";
import { keptPath } from "../prune-storage.ts";
import { nothingOnDisk } from "./disk-check.ts";
import {
  assertClean,
  findDependencyDirectories,
  holdReasonText,
  NotCleanError,
  worktreeRoots,
} from "./run-git.ts";
import type { Hold } from "./run-git.ts";
import { runWorktreePath } from "./checkout.ts";

/** What `selectRun` fills in for a run it selects. */
interface SelectedPlan {
  tasks: string[];
  paths: string[];
  containers: Map<string, string>;
  holdReasons?: Hold[];
  unjudged?: boolean;
}

/** What a prune run looks at on disk before it asks git; the end of a run has none and always asks. */
export interface DiskFirst {
  stateDirectory: string;
  records: Records;
}

// Chooses one run directory's dependency directories into `plan.paths`; returns why the run is skipped, if it is.
export async function selectRun(
  runtimeReal: string | undefined,
  run: string,
  saved: SavedRecord[],
  plan: SelectedPlan,
  now?: number,
  diskFirst?: DiskFirst,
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
  // A task whose records hold its cache is reported so only when the run is clean, so git is still asked.
  if (
    diskFirst &&
    !plan.tasks.some((task) => cacheHold(task, diskFirst.records, now)) &&
    (await nothingOnDisk(diskFirst.stateDirectory, runReal, plan.tasks))
  ) {
    plan.unjudged = true;
    return undefined;
  }
  const repository = join(runReal, "repository");
  try {
    const roots = await worktreeRoots(runReal, repository);
    // An unsuccessful run's uncommitted work and moved task ref do not skip it: only ignored paths with nothing tracked
    // beneath go (`removableByGit`), so modified and untracked files stay.
    // A cleaned checkout's missing files read as deletions, which are not work: the main copy is not judged, and in a
    // worktree the marker names, unstaged deletions are passed over. Its other worktrees are judged in full. A root is a
    // real path, so a named worktree that has become a link, or lies below one, is not among them.
    const cleaned = isCleanedCheckout(repository);
    const judged = cleaned
      ? roots.filter((root) => root !== repository)
      : roots;
    const deletionsExpected = new Set(
      cleanedWorktrees(repository).map((name) =>
        runWorktreePath(repository, name),
      ),
    );
    if (!endedUnsuccessfully(saved))
      for (const { record: other } of saved)
        // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
        await assertClean(
          judged,
          repository,
          other.runRepository?.taskRef,
          other.runRepository?.currentHead,
          deletionsExpected,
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
