// Shared fixture of the activity failure tests (`activity-failures.test.ts`, `activity-late-effects.test.ts`): a
// temporary state directory, a bounded activity request, one scripted run and its control. Not a test file.
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityRequest } from "./activity.ts";
import { runTask } from "./engine.ts";
import type { PhaseRunner, RunTaskOptions } from "./run-task-types.ts";
import type { RunOutcome } from "./activity-run-fixture.ts";
import { savedState } from "./activity-repair-typed-fixtures.ts";
import {
  SOURCE,
  coordinatorIdentity,
  outcomeOf,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";

export const LABEL = "agent:in-progress";
export const never = (): Promise<never> => new Promise(() => {});

export async function withDirectories(
  body: (directories: { root: string; state: string }) => Promise<void>
) {
  const root = await mkdtemp(join(tmpdir(), "factory-activity-fail-"));
  try {
    await body({ root, state: join(root, "state") });
  } finally {
    await chmod(join(root, "state"), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

export const request = (
  state: string,
  tracker: unknown,
  extra: Partial<ActivityRequest> = {}
) => {
  const warnings: string[] = [];
  return {
    warnings,
    activity: {
      source: SOURCE,
      createTracker: () => tracker,
      canonicalDirectory: state,
      warn: (message: string) => warnings.push(message),
      budgetMs: 200,
      ...extra,
    },
  };
};

export async function runWith(
  state: string,
  options: RunTaskOptions,
  runner: PhaseRunner = scenario("human-review")
): Promise<RunOutcome> {
  return runTask(taskNamed("activity-task"), runner, state, {
    coordinatorIdentity,
    ...options,
  }).catch((error: unknown) => ({ error }));
}

// The control run is the same execution with no activity request at all.
export async function control(root: string) {
  const directory = join(root, "control");
  await runWith(directory, {});
  return outcomeOf(await savedState(directory, "activity-task"));
}
