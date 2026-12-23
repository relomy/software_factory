// The views `runFlow` takes of the run: its scope, and the closures it calls that other modules build. Types only, so the
// flow stays under the file limit.
import type { makeCheckCorrection } from "./check-correction.ts";
import type { PhaseCall } from "./phase-execution-types.ts";
import type { makeInvalidResultEnding } from "./invalid-result-ending.ts";
import type { makeFinalReview, makePublish } from "./review-publication.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import type { WorkflowFilesGit } from "./workflow-files-need-human.ts";

type CheckCorrection = ReturnType<typeof makeCheckCorrection>;

// What `runFlow` reads of the publication writers: the base branch, for a publication recovery, and the git writer that
// lists the files a run changed, retains its commit and merges the base into it.
interface PublicationWriters {
  base?: string;
  git?: WorkflowFilesGit & {
    updateFromBase?: (request: {
      runRepository: SavedRun["runRepository"];
      commit: string;
      base: string;
      recovery?: boolean;
    }) => Promise<BaseUpdate>;
    moveHead?: (request: {
      runRepository: SavedRun["runRepository"];
      from: string;
      to: string;
    }) => void | Promise<void>;
  };
}

/** How merging the base's current tip into a run's commits went (`publication/git-publisher.ts`). */
export type BaseUpdate =
  | { result: "merged"; commit: string; baseTip: string }
  | { result: "conflict"; baseTip: string; files: string[] }
  | { result: "up-to-date"; baseTip: string };

export interface RunFlowScope {
  state: SavedRun;
  statePath: string;
  stateDirectory: string;
  task: { id: string; input: { head?: string } };
  publication?: PublicationWriters;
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
