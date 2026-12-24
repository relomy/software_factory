// The task branch reservation: an implement run pushes `factory/<task id>` at its starting commit before any model phase,
// so the branch holds the starting workflow versions until the run publishes and a workflow change on `main` cannot make
// GitHub refuse the final push (docs/coordinator/run-lifecycle.md). Records no publication event: a relabel must not go
// to publication recovery, and a retry stays possible.
import { persist } from "./run-persistence.ts";
import { finish } from "./run-outcome.ts";
import { publicationBranch } from "./publication.ts";
import type { SavedRun } from "./saved-run-resume.ts";

/** The `failedStage` of a run that ended because its reservation push failed and the branch is not on the remote. */
export const BRANCH_RESERVATION_FAILED = "branch-reservation";

export interface ReservationGit {
  reserveBranch?: (request: {
    branch: string;
    startingCommit: string;
    runRepository: NonNullable<SavedRun["runRepository"]>;
  }) => Promise<
    | { outcome: "reserved" | "not-reserved" | "not-published" }
    | { outcome: "failed"; error: string }
  >;
}

/**
 * Reserves the task branch for a new implement run that has publication writers. Returns the ended run when the push
 * failed and no branch is on the remote (after accepting the run, so the issue is labelled), and `undefined` to continue.
 */
export async function reserveTaskBranch({
  state,
  statePath,
  task,
  publication,
  reviewPullRequest,
  acceptOnce,
}: {
  state: SavedRun;
  statePath: string;
  task: { id: string };
  publication?: { git?: ReservationGit } | undefined;
  reviewPullRequest?: unknown;
  acceptOnce: () => unknown;
}): Promise<SavedRun | undefined> {
  const reserve = publication?.git?.reserveBranch;
  if (!reserve || reviewPullRequest || !state.runRepository) return undefined;
  state.currentPhase = "branch-reservation";
  const result = await reserve({
    branch: publicationBranch(task.id),
    startingCommit: state.startingCommit,
    runRepository: state.runRepository,
  });
  if (result.outcome === "failed") {
    // Accepted before the runner reports readiness, so activity finalization labels the issue (docs/coordinator/issue-activity.md).
    await acceptOnce();
    state.failedPhase = state.currentPhase;
    return await finish(statePath, state, "failed", {
      failedStage: BRANCH_RESERVATION_FAILED,
      error: result.error,
    });
  }
  state.branchReserved = result.outcome === "reserved";
  await persist(statePath, state);
  return undefined;
}
