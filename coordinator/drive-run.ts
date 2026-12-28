// What a run does once its saved run is loaded and seeded: build the closures of one run (phase, checks and correction,
// final review, invalid-result ending, publication) and run the flow over them. `runTask` calls it where these
// statements were written, inside its lease and cleanup.
import { checkRunnerResults } from "./runner-result-validation.ts";
import { makeInvalidResultEnding } from "./invalid-result-ending.ts";
import type { FixChecker } from "./review-fix-checks.ts";
import { makeCheckCorrection } from "./check-correction.ts";
import { makePhaseExecution } from "./phase-execution.ts";
import { runFlow } from "./run-flow.ts";
import { makeFinalReview, makePublish } from "./review-publication.ts";
import type { PhaseExecutionScope } from "./phase-execution-types.ts";
import type {
  PhaseRunner,
  RunTaskInput,
  RunTaskOptions,
} from "./run-task-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";

type Optional =
  | "discussionReader"
  | "publication"
  | "signal"
  | "hookGate"
  | "reviewPullRequest"
  | "initializeRunRepository";

interface DriveRunScope
  extends
    Pick<RunTaskOptions, Optional>,
    Required<Pick<RunTaskOptions, "resumePublication" | "resumeChecks">>,
    Pick<PhaseExecutionScope, "observe" | "observationIdentity"> {
  state: SavedRun;
  statePath: string;
  stateDirectory: string;
  task: RunTaskInput;
  options: RunTaskOptions;
  phaseRunner: PhaseRunner;
  activity:
    | {
        accept(state: SavedRun): unknown;
        pullRequestOpened(number: number): unknown;
      }
    | undefined;
  phaseObservation: Parameters<
    typeof makeCheckCorrection
  >[0]["phaseObservation"];
}

export async function driveRun({
  state,
  statePath,
  stateDirectory,
  task,
  options,
  phaseRunner,
  discussionReader,
  publication,
  signal,
  hookGate,
  resumePublication,
  resumeChecks,
  reviewPullRequest,
  initializeRunRepository,
  activity,
  observe,
  observationIdentity,
  phaseObservation,
}: DriveRunScope): Promise<SavedRun> {
  // Acceptance (record the attempt and its source, then add the label, best effort) happens once the agent can start
  // real work: from the runner's readiness signal, or just before a runner that has no pre-work of its own. A run
  // that fails earlier (repository initialization, workspace setup, preflight, probe) is never accepted.
  let acceptance: unknown;
  const acceptOnce = () => (acceptance ??= activity?.accept(state));

  // What the runner returns is checked here, where the engine's closures take it.
  const checkedRunner = checkRunnerResults(phaseRunner);

  // The review phase runs the checks on its fix commits, which are built after the phase they run in.
  let fixChecksOfRun: FixChecker | undefined;
  const { phase, recordSourceGitNotes, recordRunRepository } =
    makePhaseExecution({
      state,
      statePath,
      stateDirectory,
      task,
      options,
      phaseRunner: checkedRunner,
      discussionReader,
      publication,
      signal,
      acceptOnce,
      observe,
      observationIdentity,
      phaseObservation,
      checkFixes: (head) => fixChecksOfRun!(head),
    });

  const {
    attributedChecks,
    correctIfNeeded,
    rangeRejected,
    finalChecks,
    fixChecks,
    fixHeadPassed,
  } = makeCheckCorrection({
    phaseRunner: checkedRunner,
    task,
    state,
    statePath,
    signal,
    hookGate,
    publication,
    phase,
    phaseObservation,
    recordSourceGitNotes,
  });

  fixChecksOfRun = fixChecks;
  const { finalReview } = makeFinalReview({
    state,
    statePath,
    signal,
    phase,
    finalChecks,
    fixHeadPassed,
    publication,
    task,
  });

  const { endOnInvalidResult } = makeInvalidResultEnding({
    state,
    statePath,
    signal,
    attributedChecks,
    publication,
    task,
  });

  const { publish } = makePublish({
    state,
    statePath,
    signal,
    publication,
    resumePublication,
    task,
    pullRequestOpened: (number) => activity?.pullRequestOpened(number),
  });

  return await runFlow({
    state,
    statePath,
    stateDirectory,
    task,
    resumeChecks,
    resumePublication,
    reviewPullRequest,
    publication,
    signal,
    initializeRunRepository,
    recordRunRepository,
    phase,
    acceptOnce,
    attributedChecks,
    correctIfNeeded,
    rangeRejected,
    finalReview,
    endOnInvalidResult,
    publish,
  });
}
