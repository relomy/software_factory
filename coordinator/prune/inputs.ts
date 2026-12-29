// The inputs folders `prune` removes: `<state directory>/inputs/<task id>/`, the images a run downloaded from its issue.
// A folder follows its task's run directories: it is removed when every one of them is selected, none ended unsuccessfully
// and git was asked about each (`tasksToPrune`). A folder no record names goes only once no starting run can still need it. Private to `prune.ts`.
import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { inputsDirectoryOf } from "../run-storage-directory.ts";
import { errorMessageText } from "../error-output.ts";
import { isMissing } from "../missing-file.ts";
import { assertContained } from "../prune-storage.ts";
import type { Records } from "../prune-records.ts";

/**
 * How long a folder with no record is left alone. A review downloads its images while it is prepared, before it takes its
 * lease and saves its first record; `prune` holds the whole-directory lease, so no run holds a lease meanwhile, and a
 * folder this young may belong to a run that is between those two steps. The folder's modification time is the time its
 * images were written (they are replaced as a whole).
 */
const STARTING_RUN_GRACE_MS = 60 * 60 * 1000;

interface InputsPlan {
  /** The folder, or the entry of `inputs/` a record-less name gives. */
  path: string;
  /** Why it stays, when it does. */
  skipped?: string;
}

interface SelectedRun {
  tasks: string[];
  skipped?: string;
  unsuccessful?: boolean;
  unjudged?: boolean;
}

/**
 * The tasks whose inputs folders go: every run directory of the task is selected, even one with nothing to remove. An
 * unsuccessful run keeps its task's folder: only its dependency output and cache go. So does a run git was not asked
 * about: its task had no such folder then, and a review can make one at any time.
 */
export function tasksToPrune(plans: SelectedRun[]) {
  const keeps = (plan: SelectedRun) =>
    plan.skipped !== undefined || plan.unsuccessful || plan.unjudged;
  const kept = new Set(plans.filter(keeps).flatMap((plan) => plan.tasks));
  return new Set(
    plans.flatMap((plan) => plan.tasks).filter((task) => !kept.has(task)),
  );
}

/**
 * One plan for each folder under `inputs/` that a record names through a pruned run, and for each folder no record names.
 * `prunedTasks` is what `tasksToPrune` gives; any other task named by a record, such as one with a run git was not asked
 * about, keeps its folder and is not listed.
 */
async function planInputs(
  stateDirectory: string,
  records: Records,
  prunedTasks: Set<string>,
): Promise<InputsPlan[]> {
  const now = Date.now();
  const root = join(stateDirectory, "inputs");
  let names: string[];
  try {
    // `inputs/` itself must be a real folder: through a link, its entries (and the containment check) would be the target's.
    if (!(await lstat(root)).isDirectory())
      return [{ path: root, skipped: "not a folder, left in place" }];
    names = (await readdir(root)).sort();
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return [];
    return [{ path: root, skipped: `error: ${errorMessageText(error)}` }];
  }
  const recorded = new Set([
    ...records.saved.map((saved) => saved.taskId),
    ...records.unreadableTasks,
  ]);
  const plans: InputsPlan[] = [];
  for (const name of names) {
    const path = inputsDirectoryOf(stateDirectory, name);
    let stats: Stats;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time.
      stats = await lstat(path);
    } catch (error) {
      // An entry that went between `readdir` and here is gone; any other failure leaves it in place, reported.
      if (!isMissing(error))
        plans.push({ path, skipped: `error: ${errorMessageText(error)}` });
      continue;
    }
    if (!stats.isDirectory()) {
      plans.push({ path, skipped: "not a folder, left in place" });
      continue;
    }
    if (recorded.has(name)) {
      if (prunedTasks.has(name)) plans.push({ path });
      continue;
    }
    // Within the grace either way: a time ahead of the clock by more than the grace is not a starting run's.
    if (Math.abs(now - stats.mtimeMs) < STARTING_RUN_GRACE_MS) {
      plans.push({
        path,
        skipped: "no record, and a starting run may still be needed",
      });
      continue;
    }
    plans.push({ path });
  }
  return plans;
}

/** Removes (or, in a dry run, lists) the folders `planInputs` chooses and reports each; returns how many removals failed. */
export async function pruneInputs(
  stateDirectory: string,
  records: Records,
  prunedTasks: Set<string>,
  {
    dryRun,
    stopped,
    remove,
    stdout,
  }: {
    dryRun: boolean;
    stopped: () => boolean;
    remove: (path: string) => Promise<void>;
    stdout: (line: string) => void;
  },
) {
  let failed = 0;
  for (const { path, skipped } of await planInputs(
    stateDirectory,
    records,
    prunedTasks,
  )) {
    if (skipped) {
      stdout(`${path} skipped: ${skipped}`);
      continue;
    }
    if (dryRun) {
      stdout(`${path} would prune`);
      continue;
    }
    if (stopped()) {
      stdout(`${path} skipped: interrupted`);
      continue;
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time; nothing is retried.
      await assertContained(path, join(stateDirectory, "inputs"));
      // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time; nothing is retried.
      await remove(path);
      stdout(`${path} pruned`);
    } catch (error) {
      failed++;
      stdout(`${path} partly pruned`);
      stdout(`  failed: ${errorMessageText(error)}`);
    }
  }
  return failed;
}
