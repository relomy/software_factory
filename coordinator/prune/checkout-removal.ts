// Planning and doing the removal of run checkouts for `prune --remove-checkouts`: what `checkout.ts` finds in a checkout,
// turned into a decision per run and the removal itself. Private to `prune.ts`.
import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorMessageText } from "../error-output.ts";
import {
  checkoutNotDueReason,
  dependencySkipReason,
  recordedCommits,
} from "../prune-records.ts";
import type { SavedRecord } from "../prune-records.ts";
import { allocatedBytes, assertContained } from "../prune-storage.ts";
import { checkoutHold, pathExists, REMOVING_SUFFIX } from "./checkout.ts";
import type { CheckoutFacts } from "./checkout.ts";
import { realpathIfPresent } from "./run-git.ts";

// Why a run whose checkout is gone, or is being removed, has no dependency directory to remove. Neither holds back the
// task's cache or the task's other runs: the dependency directories went with the checkout.
export const CHECKOUT_SKIPPED = {
  gone: "checkout removed",
  unfinished: "checkout removal unfinished",
};

/** `gone`: nothing there; `unfinished`: only the half-removed `repository.removing` is left; `whole`: a checkout. */
export type CheckoutState = "gone" | "unfinished" | "whole";

/** What is on disk at `repository`; `both` when a half-removed `repository.removing` stands beside a whole checkout. */
async function checkoutState(repository: string) {
  const whole = await pathExists(repository);
  const unfinished = await pathExists(repository + REMOVING_SUFFIX);
  let state: CheckoutState = "gone";
  if (whole) state = "whole";
  else if (unfinished) state = "unfinished";
  return { state, both: whole && unfinished };
}

/**
 * Whether a run whose records would otherwise be selected has no whole checkout to look at (`gone` or `unfinished`), or
 * undefined when it has one: asking git about a missing directory would fail with a spawn error that says nothing.
 */
export async function missingCheckout(
  run: string,
  saved: SavedRecord[],
  now?: number,
) {
  if (dependencySkipReason(saved, now)) return undefined;
  const runReal = await realpathIfPresent(run);
  if (runReal === undefined) return undefined;
  const { state } = await checkoutState(join(runReal, "repository"));
  return state === "whole" ? undefined : state;
}

/** What one prune did with the checkouts: removed (or, in a dry run, that would be), kept, failed and already gone. */
export interface CheckoutCounts {
  removed: number;
  kept: number;
  failed: number;
  gone: number;
  bytes: number;
}

/** What `--remove-checkouts` decided for one run: the checkout stays for `hold`, or goes (or its removal is finished). */
export interface CheckoutPlan {
  runDirectory: string;
  repository: string;
  facts: CheckoutFacts;
  state: CheckoutState;
  hold?: string;
}

// Decides the checkout of each recorded run: gone, half removed, or whole with the reason it stays, if it does. The git
// side is judged once more just before the removal.
export async function planCheckouts(
  plans: {
    directory: string;
    saved?: SavedRecord[];
    checkout?: CheckoutPlan;
  }[],
  runtime: string,
  now: number,
) {
  const runtimeReal = await realpathIfPresent(runtime);
  for (const plan of plans)
    if (plan.saved)
      // oxlint-disable-next-line eslint/no-await-in-loop -- One run at a time.
      plan.checkout = await planCheckout(
        runtimeReal,
        plan.directory,
        plan.saved,
        now,
      );
}

async function planCheckout(
  runtimeReal: string | undefined,
  run: string,
  saved: SavedRecord[],
  now: number,
): Promise<CheckoutPlan> {
  const runReal = (await realpathIfPresent(run)) ?? run;
  const repository = join(runReal, "repository");
  const { state, both } = await checkoutState(repository);
  const plan: CheckoutPlan = {
    runDirectory: runReal,
    repository,
    facts: recordedCommits(saved),
    state,
  };
  if (state === "gone") return plan;
  const notDue = checkoutNotDueReason(saved, now);
  if (notDue) plan.hold = notDue;
  else if (runtimeReal === undefined || dirname(runReal) !== runtimeReal)
    plan.hold = "the run directory is outside runtime";
  else if (both)
    plan.hold = `${repository} and ${repository + REMOVING_SUFFIX} both exist`;
  else if (state === "whole")
    plan.hold = await checkoutHold(runReal, repository, plan.facts);
  return plan;
}

// Removes the checkouts planned for removal, after the dependency output of every run. Each one is judged once more just
// before it goes, and is first renamed to `repository.removing`: the rename is atomic, so `repository/` is never half
// there, and a removal cut off leaves only the `.removing` folder, which the next prune finishes without judging it.
export async function pruneCheckouts(
  plans: { directory: string; checkout?: CheckoutPlan }[],
  {
    dryRun,
    remove,
    stdout,
    signal,
  }: {
    dryRun: boolean;
    remove: (path: string) => Promise<void>;
    stdout: (line: string) => void;
    signal: AbortSignal;
  },
) {
  const counts: CheckoutCounts = {
    removed: 0,
    kept: 0,
    failed: 0,
    gone: 0,
    bytes: 0,
  };
  for (const plan of plans) {
    const { checkout } = plan;
    if (!checkout) continue;
    if (checkout.state === "gone") {
      counts.gone++;
      continue;
    }
    const removing = checkout.repository + REMOVING_SUFFIX;
    const finishing = checkout.state === "unfinished";
    const path = finishing ? removing : checkout.repository;
    const keep = (reason: string) => {
      counts.kept++;
      stdout(`${plan.directory} checkout kept: ${reason}`);
    };
    if (checkout.hold) {
      keep(checkout.hold);
      continue;
    }
    if (dryRun) {
      counts.removed++;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Measure one path at a time.
      counts.bytes += await allocatedBytes(path, new Set());
      stdout(
        `${plan.directory} checkout would ${finishing ? "finish removing" : "remove"}: ${path}`,
      );
      continue;
    }
    if (signal.aborted) {
      keep("interrupted");
      continue;
    }
    let renamed = finishing;
    try {
      if (!finishing) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
        const hold = await checkoutHold(
          checkout.runDirectory,
          checkout.repository,
          checkout.facts,
        );
        if (hold) {
          keep(hold);
          continue;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
        await rename(checkout.repository, removing);
        renamed = true;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      await assertContained(removing, checkout.runDirectory);
      // oxlint-disable-next-line eslint/no-await-in-loop -- One checkout at a time.
      await remove(removing);
      counts.removed++;
      stdout(`${plan.directory} checkout removed: ${checkout.repository}`);
    } catch (error) {
      counts.failed++;
      stdout(
        `${plan.directory} checkout removal failed: ${errorMessageText(error)}${renamed ? `; ${removing} is left, and the next prune finishes removing it` : "; the checkout is untouched"}`,
      );
    }
  }
  return counts;
}

export const checkoutSummary = (counts: CheckoutCounts, dryRun: boolean) =>
  `checkouts: ${dryRun ? "would remove" : "removed"} ${counts.removed}, kept ${counts.kept}, failed ${counts.failed}, already gone ${counts.gone}${dryRun ? `; would free about ${counts.bytes} bytes more (allocated bytes, includes the dependency directories above)` : ""}`;
