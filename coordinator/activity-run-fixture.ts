// Shared fixture of the engine activity tests (`activity.test.ts`, `activity-scope.test.ts`): a temporary state
// directory, an activity request for the canonical directory and one scripted run. Not a test file.
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityRequest } from "./activity.ts";
import { runTask } from "./engine.ts";
import type { RunTaskInput, RunTaskOptions } from "./run-task-types.ts";
import {
  SOURCE,
  coordinatorIdentity,
  scenario,
  taskNamed,
} from "./activity-fixtures.ts";

export const LABEL = "agent:in-progress";

/** What a test body receives: a temporary root and the state directory under it. */
interface Directories {
  root: string;
  state: string;
}

/** A run's outcome as the tests read it: the saved run, or the error it was rejected with. */
export interface RunOutcome {
  status?: string;
  error?: unknown;
}

export async function withDirectories(
  body: (directories: Directories) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "factory-activity-"));
  try {
    await body({ root, state: join(root, "state") });
  } finally {
    await chmod(join(root, "state"), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

// An activity request for a run whose state directory is the canonical one.
export function activityFor(
  state: string,
  tracker: unknown,
  extra: Partial<ActivityRequest> = {},
) {
  const warnings: string[] = [];
  return {
    warnings,
    activity: {
      source: SOURCE,
      createTracker: () => tracker,
      canonicalDirectory: state,
      warn: (message: string) => warnings.push(message),
      ...extra,
    },
  };
}

export async function run(
  name: string,
  state: string,
  options: RunTaskOptions = {},
  task: RunTaskInput = taskNamed("activity-task"),
) {
  const calls: string[] = [];
  const result: RunOutcome = await runTask(task, scenario(name, calls), state, {
    coordinatorIdentity,
    ...options,
  }).catch((error: unknown) => ({ error }));
  return { result, calls };
}
