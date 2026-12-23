// A publication push GitHub refuses for a workflow file the run did not change: the run began on an older base than
// the one GitHub compares the new branch with, so a workflow file the base changed since reads as the run's own. The run
// merges the base's current tip into its commits, runs the configured checks on the result and publishes that commit. A
// conflict or failed checks end the run with the finished commit kept; reapplying `agent:implement` takes this path again
// without pushing the refused commit.
import { persist } from "./run-persistence.ts";
import { checksFailed, finish } from "./run-outcome.ts";
import type { RunFlowScope } from "./run-flow-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import { WorkflowPushRefused } from "./workflow-files-need-human.ts";

/** The `failedStage` of a run the base's merge conflicted with. */
export const UPDATE_FROM_BASE_CONFLICT = "update-from-base-conflict";
/** The `failedStage` of a run whose checks failed on the merged commit. */
export const UPDATE_FROM_BASE_CHECKS = "update-from-base-checks";

type Scope = Pick<
  RunFlowScope,
  "state" | "statePath" | "phase" | "publication" | "publish"
>;

/**
 * Publishes the run's head; when GitHub refuses the push for a workflow file, updates the run from the base and
 * publishes the merged commit. Returns the ended run when the update ends it, otherwise undefined: the head is published.
 * Any other failure, and a second refusal, throw.
 */
export async function publishWithBaseUpdate({
  state,
  statePath,
  phase,
  publication,
  publish,
}: Scope): Promise<SavedRun | undefined> {
  const { updateFromBase, moveHead } = publication?.git ?? {};
  const runRepository = state.runRepository;
  const refused = state.pushRefusal?.commit === state.currentHead;
  if (!refused) {
    try {
      await publish();
      return undefined;
    } catch (error) {
      if (
        !(error instanceof WorkflowPushRefused) ||
        !updateFromBase ||
        !moveHead ||
        !runRepository
      )
        throw error;
      state.pushRefusal = {
        commit: state.currentHead,
        at: new Date().toISOString(),
      };
      await persist(statePath, state);
    }
  }
  if (!updateFromBase || !moveHead || !runRepository)
    throw new Error(
      "The saved run records a push GitHub refused, but its publisher cannot update a run from the base; inspect the saved run",
    );
  const commit = state.currentHead;
  const base = publication?.base ?? "main";
  const update = await updateFromBase({
    runRepository,
    commit,
    base,
    recovery: refused,
  });
  if (update.result === "up-to-date")
    throw new WorkflowPushRefused(
      `GitHub refused the push of ${commit} for a workflow file, but the run's commits already hold the tip of ${base} (${update.baseTip}) and change none`,
    );
  if (update.result === "conflict")
    return await finish(statePath, state, "failed", {
      failedStage: UPDATE_FROM_BASE_CONFLICT,
      error: `GitHub refused the push of ${commit} because ${base} changed a workflow file since the run began, and merging ${base} (${update.baseTip}) into the run's commits conflicts in ${update.files.join(", ")}; the finished commit ${commit} is kept`,
      publicationNeedsAttention: true,
    });
  const checks = await checkOnMerge({
    state,
    statePath,
    phase,
    moveHead,
    runRepository,
    commit,
    merge: update,
  });
  if (checks.result !== "passed")
    return await finish(
      statePath,
      state,
      "checks-failed",
      checksFailed(state, {
        failedStage: UPDATE_FROM_BASE_CHECKS,
        error: `GitHub refused the push of ${commit} because ${base} changed a workflow file since the run began; the checks failed on the merge of ${base} (${update.baseTip}) into the run's commits, ${update.commit}; the finished commit ${commit} is kept`,
        findings: checks.findings ?? [],
        publicationNeedsAttention: true,
      }),
    );
  state.events.push({
    type: "base-updated",
    base,
    baseTip: update.baseTip,
    from: commit,
    commit: update.commit,
    at: new Date().toISOString(),
  });
  await persist(statePath, state);
  await publish();
  return undefined;
}

/**
 * Makes the merge commit the run's head, in its repository as in its saved record, and runs the configured checks on it.
 * Passed, the run stays on the merge; failed or unable to run, the finished commit is put back.
 */
async function checkOnMerge({
  state,
  statePath,
  phase,
  moveHead,
  runRepository,
  commit,
  merge,
}: {
  state: SavedRun;
  statePath: string;
  phase: Scope["phase"];
  moveHead: (request: {
    runRepository: SavedRun["runRepository"];
    from: string;
    to: string;
  }) => void | Promise<void>;
  runRepository: SavedRun["runRepository"];
  commit: string;
  merge: { commit: string; baseTip: string };
}) {
  await moveHead({ runRepository, from: commit, to: merge.commit });
  state.currentHead = merge.commit;
  state.baseUpdate = { baseTip: merge.baseTip };
  await persist(statePath, state);
  const putBack = async () => {
    await moveHead({ runRepository, from: merge.commit, to: commit });
    state.currentHead = commit;
    delete state.baseUpdate;
    await persist(statePath, state);
  };
  let checks;
  try {
    checks = await phase("checks", { head: merge.commit });
  } catch (error) {
    await putBack();
    throw error;
  }
  if (checks.result !== "passed") await putBack();
  return checks;
}
