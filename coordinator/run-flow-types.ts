// The views `runFlow` takes of the run: its scope, and the closures it calls that other modules build. Types only, so the
// flow stays under the file limit.
import type { ReservationGit } from "./branch-reservation.ts";
import type { makeCheckCorrection } from "./check-correction.ts";
import type { PhaseCall } from "./phase-execution-types.ts";
import type { makeInvalidResultEnding } from "./invalid-result-ending.ts";
import type { makeFinalReview, makePublish } from "./review-publication.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import type { RescueGit } from "./unpushed-commits.ts";
import type { WorkflowFilesGit } from "./workflow-files-need-human.ts";

type CheckCorrection = ReturnType<typeof makeCheckCorrection>;

// What `runFlow` reads of the publication writers: the base branch, for a publication recovery, and the git writer that
// lists the files a run changed and retains its commit.
interface PublicationWriters {
  base?: string;
  git?: WorkflowFilesGit & ReservationGit & RescueGit;
  tracker?: unknown;
}

export interface RunFlowScope {
  state: SavedRun;
  statePath: string;
  stateDirectory: string;
  task: { id: string; input: { head?: string } };
  publication?: PublicationWriters;
  signal?: AbortSignal;
  resumePublication: boolean;
  resumeChecks: boolean;
  reviewPullRequest?: unknown;
  initializeRunRepository?: (request: {
    startingCommit: string;
    taskId: string;
    record: (metadata: object) => Promise<void>;
  }) => Promise<unknown>;
  recordRunRepository: (metadata: object) => Promise<void>;
  phase: PhaseCall;
  acceptOnce: () => unknown;
  attributedChecks: CheckCorrection["attributedChecks"];
  correctIfNeeded: CheckCorrection["correctIfNeeded"];
  rangeRejected: CheckCorrection["rangeRejected"];
  finalReview: ReturnType<typeof makeFinalReview>["finalReview"];
  endOnInvalidResult: ReturnType<
    typeof makeInvalidResultEnding
  >["endOnInvalidResult"];
  publish: ReturnType<typeof makePublish>["publish"];
}
