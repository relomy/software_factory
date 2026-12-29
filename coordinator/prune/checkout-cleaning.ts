// Deciding and doing the cleaning of run checkouts for `prune --clean-checkouts`: which runs are eligible by their
// records, what `checkout.ts` finds deletable in each, the deletions and their report. Private to `prune.ts`.
import { lstatSync, readdirSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isCleanedCheckout, markCheckoutCleaned } from "../cleaned-checkout.ts";
import { errorMessageText } from "../error-output.ts";
import { isMissing } from "../missing-file.ts";
import { cacheHold, checkoutNotDueReason } from "../prune-records.ts";
import type { Records, SavedRecord } from "../prune-records.ts";
import { allocatedBytes } from "../prune-storage.ts";
import {
  checkoutContents,
  headPathsOf,
  holdsFile,
  isBuildOutput,
  reachable,
} from "./checkout.ts";
import type { CheckoutContents } from "./checkout.ts";
import { realpathIfPresent } from "./run-git.ts";

/** What `--clean-checkouts` found for one run: why its checkout stays, or what may go and its bytes. */
export type CheckoutPlan =
  | { hold: string }
  | (CheckoutContents & { bytes: number });

export interface CleaningPlan {
  directory: string;
  saved?: SavedRecord[];
  /** The dependency directories and cache this prune removes. */
  paths: string[];
  temporary: string[];
  checkout?: CheckoutPlan;
}

// Why the records keep the checkout of the run directory: the rules `prune` keeps a cache and temp folders by, over
// every task that names the directory.
async function recordHold(
  runtimeReal: string | undefined,
  run: string,
  records: Records,
  now: number,
) {
  const runReal = (await realpathIfPresent(run)) ?? run;
  const saved: SavedRecord[] = [];
  const elsewhere: string[] = [];
  for (const item of records.saved) {
    const path = item.record.runRepository?.repositoryPath;
    if (typeof path !== "string") continue;
    const named = dirname(resolve(path));
    // oxlint-disable-next-line eslint/no-await-in-loop -- One record at a time.
    if (((await realpathIfPresent(named)) ?? named) !== runReal) continue;
    saved.push(item);
    if (resolve(path) !== join(named, "repository")) elsewhere.push(path);
  }
  if (saved.length === 0) return "no record names it";
  if (runtimeReal === undefined || dirname(runReal) !== runtimeReal)
    return "the run directory is outside runtime";
  if (elsewhere.length > 0)
    return `a record names another repository folder, ${elsewhere[0]}`;
  for (const task of new Set(saved.map((item) => item.taskId))) {
    const held = cacheHold(task, records, now);
    if (held) return held;
  }
  return checkoutNotDueReason(saved, now);
}

/** Looks at the checkout of each recorded run, adding the bytes it would free to `seen`'s total. Deletes nothing. */
export async function planCheckouts(
  plans: CleaningPlan[],
  runtime: string,
  records: Records,
  now: number,
  seen: Set<string>,
) {
  const runtimeReal = await realpathIfPresent(runtime);
  let total = 0;
  for (const plan of plans) {
    if (!plan.saved) continue;
    const runReal =
      // oxlint-disable-next-line eslint/no-await-in-loop -- One run at a time.
      (await realpathIfPresent(plan.directory)) ?? plan.directory;
    try {
      const hold =
        // oxlint-disable-next-line eslint/no-await-in-loop -- One run at a time.
        await recordHold(runtimeReal, runReal, records, now);
      const contents = hold
        ? { hold }
        : // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
          await checkoutContents(join(runReal, "repository"), [
            ...plan.paths,
            ...plan.temporary,
          ]);
      if ("hold" in contents) {
        plan.checkout = contents;
        continue;
      }
      let bytes = 0;
      for (const path of [
        ...contents.folders,
        ...contents.files.map((file) => join(contents.repository, file.path)),
      ])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Measure one path at a time.
        bytes += await allocatedBytes(path, seen);
      total += bytes;
      plan.checkout = { ...contents, bytes };
    } catch (error) {
      plan.checkout = {
        hold: `it could not be read: ${errorMessageText(error)}`,
      };
    }
  }
  return total;
}

export interface CleaningDependencies {
  /** Removes one build folder. */
  remove: (path: string) => Promise<void>;
  /** Deletes one tracked file. */
  removeFile: (path: string) => Promise<void>;
  /** The saved records, read again just before each checkout is cleaned. */
  reload: () => Promise<Records>;
  runtime: string;
  now: number;
  signal: AbortSignal;
  stdout: (line: string) => void;
}

const INTERRUPTED = "the prune was interrupted";

// Deletes what `contents` lists, each judged once more just before it goes: build folders first (a project file marks
// them, and it is itself a tracked file), and no tracked file when a folder stayed.
async function cleanCheckout(
  contents: CheckoutContents,
  { remove, removeFile, signal, now }: CleaningDependencies,
) {
  const { repository } = contents;
  const names = new Map<string, Set<string>>();
  const failures: string[] = [];
  let deleted = 0;
  let bytes = 0;
  const seen = new Set<string>();
  const stopped = (reasons: string[]) => ({
    deleted,
    bytes,
    failures: reasons,
  });
  markCheckoutCleaned(repository, new Date(now));
  const headPaths = await headPathsOf(repository);
  for (const folder of contents.folders) {
    if (signal.aborted) return stopped([INTERRUPTED]);
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time.
      if (!(await isBuildOutput(repository, folder, headPaths))) continue;
      const files = readdirSync(folder, {
        recursive: true,
        withFileTypes: true,
      }).filter((entry) => !entry.isDirectory()).length;
      // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time.
      const size = await allocatedBytes(folder, seen);
      // oxlint-disable-next-line eslint/no-await-in-loop -- One folder at a time.
      await remove(folder);
      deleted += files;
      bytes += size;
    } catch (error) {
      failures.push(`${folder}: ${errorMessageText(error)}`);
    }
  }
  if (failures.length > 0) return stopped(failures);
  for (const file of contents.files) {
    if (signal.aborted) return stopped([INTERRUPTED]);
    const path = join(repository, file.path);
    try {
      if (!holdsFile(repository, file, names)) continue;
      const size = lstatSync(path).blocks * 512;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Delete one file at a time.
      await removeFile(path);
      deleted++;
      bytes += size;
    } catch (error) {
      failures.push(`${path}: ${errorMessageText(error)}`);
    }
  }
  return stopped(failures);
}

// Removes the folders of tracked files that are left empty; `rmdir` refuses one that is not.
async function removeEmptied(contents: CheckoutContents) {
  const names = new Map<string, Set<string>>();
  for (const folder of contents.tracked) {
    const below = folder.slice(contents.repository.length + 1);
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Deepest first, one at a time.
      if (reachable(contents.repository, below, names)) await rmdir(folder);
    } catch (error) {
      const stays =
        isMissing(error, { notADirectory: true }) ||
        (error instanceof Error &&
          "code" in error &&
          error.code === "ENOTEMPTY");
      if (!stays) throw error;
    }
  }
}

interface Counts {
  cleaned: number;
  kept: number;
  failed: number;
  empty: number;
}

// Cleans, or in a dry run describes, one planned checkout.
async function cleanOne(
  run: string,
  contents: CheckoutContents & { bytes: number },
  counts: Counts,
  dryRun: boolean,
  dependencies: CleaningDependencies,
) {
  const { stdout, reload, runtime, now, signal } = dependencies;
  const nothing = contents.deletable === 0;
  if (dryRun) {
    counts[nothing ? "empty" : "cleaned"]++;
    if (!nothing)
      stdout(
        `${run} checkout would clean: ${contents.deletable} files (${contents.bytes} bytes), ${contents.left} files left`,
      );
    return;
  }
  const keep = (reason: string) => {
    counts.kept++;
    stdout(`${run} checkout kept: ${reason}`);
  };
  if (signal.aborted) return keep("interrupted");
  const hold = await recordHold(
    await realpathIfPresent(runtime),
    run,
    await reload(),
    now,
  );
  if (hold) return keep(hold);
  const result = nothing
    ? { deleted: 0, bytes: 0, failures: [] }
    : await cleanCheckout(contents, dependencies);
  // Also finishes the folders of a cleaning cut off after its last file.
  if (result.failures.length === 0 && isCleanedCheckout(contents.repository))
    await removeEmptied(contents);
  if (result.failures.length > 0) {
    counts.failed++;
    stdout(
      `${run} checkout partly cleaned: ${result.deleted} files deleted; the next prune continues it`,
    );
    for (const failure of result.failures) stdout(`  failed: ${failure}`);
  } else if (nothing) counts.empty++;
  else {
    counts.cleaned++;
    stdout(
      `${run} checkout cleaned: ${result.deleted} files (${result.bytes} bytes) deleted, ${contents.left + contents.deletable - result.deleted} files left`,
    );
  }
}

/** Cleans the planned checkouts, after the dependency output of every run; returns the closing line and the failures. */
export async function cleanCheckouts(
  plans: CleaningPlan[],
  dryRun: boolean,
  dependencies: CleaningDependencies,
) {
  const counts: Counts = { cleaned: 0, kept: 0, failed: 0, empty: 0 };
  const { stdout } = dependencies;
  for (const plan of plans) {
    const { checkout } = plan;
    if (!checkout) continue;
    if ("hold" in checkout) {
      counts.kept++;
      stdout(`${plan.directory} checkout kept: ${checkout.hold}`);
      continue;
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      await cleanOne(plan.directory, checkout, counts, dryRun, dependencies);
    } catch (error) {
      counts.failed++;
      stdout(
        `${plan.directory} checkout cleaning failed: ${errorMessageText(error)}`,
      );
    }
  }
  return {
    failed: counts.failed,
    summary: `checkouts: ${dryRun ? "would clean" : "cleaned"} ${counts.cleaned}, kept ${counts.kept}, failed ${counts.failed}, nothing to delete ${counts.empty}`,
  };
}
