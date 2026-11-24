// The views `runFlow` takes of the run: its scope, and the closures it calls that other modules build. Types only, so the
// flow stays under the file limit.
import type { makeCheckCorrection } from "./check-correction.ts";
import type { makePhaseExecution } from "./phase-execution.ts";
import type { makeInvalidResultEnding } from "./invalid-result-ending.ts";
import type { makeFinalReview, makePublish } from "./review-publication.ts";
import type { SavedRun } from "./saved-run-resume.ts";

type CheckCorrection = ReturnType<typeof makeCheckCorrection>;

// What `runFlow` reads of the publication writers: the base branch, for a publication recovery.
interface PublicationWriters {
  base?: string;
}

// A publication recovery runs only with publication writers (`runTask` refuses it otherwise), so the two travel together.
type PublicationScope =
  | { resumePublication: true; publication: PublicationWriters }
  | { resumePublication: false; publication?: PublicationWriters };

export type RunFlowScope = PublicationScope & {
  state: SavedRun;
  statePath: string;
  stateDirectory: string;
  task: { id: string; input: { head?: string } };
  resumeChecks: boolean;
  reviewPullRequest?: unknown;
  initializeRunRepository?: (request: {
    startingCommit: string | undefined;
    taskId: string;
    record: (metadata: object) => Promise<void>;
  }) => Promise<unknown>;
  recordRunRepository: (metadata: object) => Promise<void>;
  phase: ReturnType<typeof makePhaseExecution>["phase"];
  acceptOnce: () => unknown;
  attributedChecks: CheckCorrection["attributedChecks"];
  correct: CheckCorrection["correct"];
  correctIfNeeded: CheckCorrection["correctIfNeeded"];
  rangeRejected: CheckCorrection["rangeRejected"];
  finalReview: ReturnType<typeof makeFinalReview>["finalReview"];
  endOnInvalidResult: ReturnType<
    typeof makeInvalidResultEnding
  >["endOnInvalidResult"];
  publish: ReturnType<typeof makePublish>["publish"];
  // `correctionRequest` returns null when nothing needs correction; the publication recovery reads `.findings` of it
  // only after `rangeRejected()` reported a detected hook bypass, which no type can show. The `any` below is the disable-commented stand-in.
  correctionRequest: (request: {
    checks: unknown;
    hookBypass?: unknown;
    // oxlint-disable-next-line typescript/no-explicit-any -- the caller reads `.findings` of a result no type can narrow, until #371
  }) => any;
};
