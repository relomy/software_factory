// The run summary of an `update-branch` run (`run-summary-<runId>.json`, #1367): the file the other operations write,
// in the same diagnostics folder and schema, so a reader that lists recent runs from summaries lists these. It names
// the run's operation, target and outcome and its true start and end; the run has no model or token facts to add (the
// conflict phase's sessions are not exposed to it), so its one phase has no sessions. Best effort: a failure to build or
// write it is reported as a lifecycle write failure is and never reaches the run.
import { join } from "node:path";
import { resolveCoordinatorRevision } from "../coordinator-revision.ts";
import type { UpdateBranchOutcome } from "../run-record.ts";
import { createProcessDiagnostics } from "../process-diagnostics.ts";
import { buildRunSummary } from "../run-summary.ts";

export interface UpdateBranchSummary {
  /** Saves the summary with the run's end, or with no outcome and no phase when the run ended before it had one. Only
   * the first call writes: a run that concluded and then failed keeps the outcome it reached. */
  record(outcome: UpdateBranchOutcome | null): Promise<void>;
}

/** Starts the summary of one run; its clock starts here. `repo` is the origin's `owner/name`, in its canonical case. */
export function startUpdateBranchSummary({
  stateDirectory,
  runId,
  repo,
  pullRequest,
}: {
  stateDirectory: string;
  runId: string;
  repo: string;
  pullRequest: number;
}): UpdateBranchSummary {
  const startedAt = new Date().toISOString();
  // The folder is named for the run, as a Review's is for its task, and the file for a fresh diagnostics id.
  const diagnosticsDirectory = join(stateDirectory, "diagnostics", runId);
  const diagnostics = createProcessDiagnostics({
    diagnosticsDirectory,
    taskId: runId,
  });
  let recorded = false;
  return {
    async record(outcome) {
      if (recorded) return;
      recorded = true;
      const endedAt = new Date().toISOString();
      await diagnostics.recordSummary(() =>
        buildRunSummary({
          runId: diagnostics.runId,
          revision: resolveCoordinatorRevision(),
          target: { repo, number: pullRequest },
          operation: "update-branch",
          // Only the closed outcome: no reason, detail or comment text of the run enters the file.
          outcome: outcome === null ? null : { status: outcome },
          phases:
            outcome === null
              ? []
              : [
                  {
                    kind: "merge",
                    attempt: 1,
                    startedAt,
                    endedAt,
                    result: outcome,
                  },
                ],
          diagnosticsDirectory,
        }),
      );
    },
  };
}
