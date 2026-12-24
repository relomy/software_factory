// The start of a new run's repository: initialize it, then reserve the task branch (`branch-reservation.ts`) before any
// model phase. A saved run that already has its run repository is left as it is.
import { persist } from "./run-persistence.ts";
import { reserveTaskBranch } from "./branch-reservation.ts";
import type { RunFlowScope } from "./run-flow-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";

type StartScope = Pick<
  RunFlowScope,
  | "state"
  | "statePath"
  | "task"
  | "publication"
  | "reviewPullRequest"
  | "initializeRunRepository"
  | "recordRunRepository"
  | "acceptOnce"
>;

/** Returns the ended run when the reservation failed with no branch on the remote, and `undefined` to go on. */
export async function startRunRepository(
  scope: StartScope,
): Promise<SavedRun | undefined> {
  const { state, statePath, task, initializeRunRepository } = scope;
  if (!initializeRunRepository || state.runRepository) return undefined;
  state.currentPhase = "repository-initialization";
  await persist(statePath, state);
  await initializeRunRepository({
    startingCommit: state.startingCommit,
    taskId: task.id,
    record: scope.recordRunRepository,
  });
  return await reserveTaskBranch(scope);
}
