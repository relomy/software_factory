// The saved-run file's shape, checked where the file is loaded. `SavedRun` is derived from `parseSavedRun` and from
// nothing else, so the type claims exactly what the parsers check: a field the engine reads is parsed here or it is
// `unknown`. A parser returns a copy that keeps every other field of the record as it was, so the on-disk format is
// unchanged and a run the coordinator wrote before still loads (no migration).

import { isTransientCause, type AutomaticRetry } from "./transient-fault.ts";
import {
  anything,
  count,
  fail,
  fields,
  flag,
  list,
  open,
  ShapeError,
  text,
} from "./shape-parsers.ts";

function attributedFailure(value: unknown, at: string) {
  const failure = fields(value, at);
  return open(failure, {
    check: text(failure.check, `${at}.check`),
    attribution: text(failure.attribution, `${at}.attribution`),
  });
}

function checkAttempt(value: unknown, at: string) {
  const attempt = fields(value, at);
  return open(attempt, {
    attempt: count(attempt.attempt, `${at}.attempt`),
    head: text(attempt.head, `${at}.head`),
    result: text(attempt.result, `${at}.result`),
    ...(attempt.attribution === undefined
      ? {}
      : {
          attribution: list(
            attempt.attribution,
            `${at}.attribution`,
            attributedFailure,
          ),
        }),
  });
}

function phaseResult(value: unknown, at: string) {
  const result = fields(value, at);
  return { ...result, result: text(result.result, `${at}.result`) };
}

function historyEntry(value: unknown, at: string) {
  const entry = fields(value, at);
  return {
    ...entry,
    phase: text(entry.phase, `${at}.phase`),
    status: text(entry.status, `${at}.status`),
    ...(entry.attempt === undefined
      ? {}
      : { attempt: count(entry.attempt, `${at}.attempt`) }),
    ...(entry.result === undefined
      ? {}
      : { result: phaseResult(entry.result, `${at}.result`) }),
    ...(entry.evidence === undefined
      ? {}
      : { evidence: list(entry.evidence, `${at}.evidence`, anything) }),
    ...(entry.checksError === undefined
      ? {}
      : { checksError: text(entry.checksError, `${at}.checksError`) }),
  };
}

// An automatic retry of a transient fault (ADR 0009): the phase and the attempt that failed, the cause, and when.
function automaticRetry(value: unknown, at: string): AutomaticRetry {
  const retry = fields(value, at);
  return {
    ...retry,
    phase: text(retry.phase, `${at}.phase`),
    attempt: count(retry.attempt, `${at}.attempt`),
    cause: isTransientCause(retry.cause)
      ? retry.cause
      : fail(`${at}.cause`, "a transient cause"),
    at: text(retry.at, `${at}.at`),
  };
}

function savedEvent(value: unknown, at: string) {
  const event = fields(value, at);
  return open(event, { type: text(event.type, `${at}.type`) });
}

function reviewedHead(value: unknown, at: string) {
  const reviewed = fields(value, at);
  return {
    ...reviewed,
    head: text(reviewed.head, `${at}.head`),
    ...(reviewed.resultHead === undefined
      ? {}
      : { resultHead: text(reviewed.resultHead, `${at}.resultHead`) }),
  };
}

function pullRequestRecord(value: unknown, at: string) {
  const pullRequest = fields(value, at);
  return open(pullRequest, {
    number: count(pullRequest.number, `${at}.number`),
    ...(pullRequest.title === undefined
      ? {}
      : { title: text(pullRequest.title, `${at}.title`) }),
    ...(pullRequest.body === undefined
      ? {}
      : { body: text(pullRequest.body, `${at}.body`) }),
  });
}

function publicationRecord(value: unknown, at: string) {
  const publication = fields(value, at);
  return open(publication, {
    ...(publication.pullRequest === undefined
      ? {}
      : {
          pullRequest:
            publication.pullRequest === null
              ? null
              : pullRequestRecord(publication.pullRequest, `${at}.pullRequest`),
        }),
    ...(publication.branch === undefined
      ? {}
      : { branch: text(publication.branch, `${at}.branch`) }),
    ...(publication.commit === undefined
      ? {}
      : { commit: text(publication.commit, `${at}.commit`) }),
  });
}

function runRepositoryRecord(value: unknown, at: string) {
  const repository = fields(value, at);
  return open(repository, {
    repositoryPath: text(repository.repositoryPath, `${at}.repositoryPath`),
    status: text(repository.status, `${at}.status`),
    currentHead: text(repository.currentHead, `${at}.currentHead`),
  });
}

// A recorded run repository as `reopenRunRepository` and `reconcileRunRepository` read it: the saved record, and the
// starting commit, task ref and task workspace they pass to Git and resolve as paths.
function recordedRunRepositoryRecord(value: unknown, at: string) {
  const repository = runRepositoryRecord(value, at);
  return open(repository, {
    repositoryPath: repository.repositoryPath,
    status: repository.status,
    currentHead: repository.currentHead,
    startingCommit: text(repository.startingCommit, `${at}.startingCommit`),
    taskRef: text(repository.taskRef, `${at}.taskRef`),
    ...(repository.taskWorkspace === undefined
      ? {}
      : {
          taskWorkspace: text(repository.taskWorkspace, `${at}.taskWorkspace`),
        }),
  });
}

function unchangedCorrectionRecord(value: unknown) {
  const record = fields(value, "unchangedCorrection");
  return open(record, {
    head: text(record.head, "unchangedCorrection.head"),
  });
}

function hookBypassRecord(value: unknown, at: string) {
  const bypass = fields(value, at);
  return open(bypass, { detected: flag(bypass.detected, `${at}.detected`) });
}

function executionConfigRecord(value: unknown, at: string) {
  const config = fields(value, at);
  return open(config, {
    ...(config.runner === undefined
      ? {}
      : { runner: text(config.runner, `${at}.runner`) }),
    ...(config.readinessOnly === undefined
      ? {}
      : { readinessOnly: flag(config.readinessOnly, `${at}.readinessOnly`) }),
  });
}

function savedRunRecord(value: unknown) {
  const run = fields(value, "the record");
  return open(run, {
    taskId: text(run.taskId, "taskId"),
    status: text(run.status, "status"),
    currentHead: text(run.currentHead, "currentHead"),
    startingCommit: text(run.startingCommit, "startingCommit"),
    correctionCycles: count(run.correctionCycles, "correctionCycles"),
    history: list(run.history, "history", historyEntry),
    checkAttempts: list(run.checkAttempts, "checkAttempts", checkAttempt),
    events: list(run.events, "events", savedEvent),
    reviewedHeads: list(run.reviewedHeads, "reviewedHeads", reviewedHead),
    ...(run.automaticRetries === undefined
      ? {}
      : {
          automaticRetries: list(
            run.automaticRetries,
            "automaticRetries",
            automaticRetry,
          ),
        }),
    ...(run.currentPhase === undefined
      ? {}
      : { currentPhase: text(run.currentPhase, "currentPhase") }),
    // The line a review that owes screenshots puts at the top of its comment (browser-review-runner/visual-evidence.ts).
    ...(run.unmetVisualEvidenceNote === undefined
      ? {}
      : {
          unmetVisualEvidenceNote: text(
            run.unmetVisualEvidenceNote,
            "unmetVisualEvidenceNote",
          ),
        }),
    // Why the review's screenshots block shows no "before" (browser-review-runner/browser-base.ts).
    ...(run.reviewBeforeNote === undefined
      ? {}
      : { reviewBeforeNote: text(run.reviewBeforeNote, "reviewBeforeNote") }),
    ...(run.publication === undefined
      ? {}
      : { publication: publicationRecord(run.publication, "publication") }),
    ...(run.runRepository === undefined
      ? {}
      : {
          runRepository: runRepositoryRecord(
            run.runRepository,
            "runRepository",
          ),
        }),
    // Whether the run pushed its task branch at its starting commit before any phase (`branch-reservation.ts`).
    ...(run.branchReserved === undefined
      ? {}
      : { branchReserved: flag(run.branchReserved, "branchReserved") }),
    ...(run.hookBypass === undefined
      ? {}
      : { hookBypass: hookBypassRecord(run.hookBypass, "hookBypass") }),
    // The head a correction reported completion on without a commit, so the checks reran on it once
    // (`check-correction.ts`).
    ...(run.unchangedCorrection === undefined
      ? {}
      : {
          unchangedCorrection: unchangedCorrectionRecord(
            run.unchangedCorrection,
          ),
        }),
    ...(run.executionConfig === undefined
      ? {}
      : {
          executionConfig: executionConfigRecord(
            run.executionConfig,
            "executionConfig",
          ),
        }),
    ...(run.pullRequestReview === undefined
      ? {}
      : {
          pullRequestReview: fields(run.pullRequestReview, "pullRequestReview"),
        }),
    ...(run.sourceGitInformational === undefined
      ? {}
      : {
          sourceGitInformational: list(
            run.sourceGitInformational,
            "sourceGitInformational",
            text,
          ),
        }),
  });
}

/** The saved run as the engine reads it: what `parseSavedRun` returns, and nothing it did not check. */
export type SavedRun = ReturnType<typeof savedRunRecord>;

/** The run repository record of a saved run, as `parseRunRepository` checks it. */
export type SavedRunRepository = ReturnType<typeof runRepositoryRecord>;

/** A recorded run repository as `parseRecordedRunRepository` checks it for reopening. */
export type RecordedRunRepository = ReturnType<
  typeof recordedRunRepositoryRecord
>;

/**
 * Checks a record against the shape the engine reads and returns it typed, refusing one that does not match. A
 * `loaded` record is one read from the saved-run file; a `new` one is the engine's own start of a run, built through
 * the same parsers so a fresh run has the type a resumed one has.
 */
export function parseSavedRun(
  value: unknown,
  { taskId, origin }: { taskId: string; origin: "loaded" | "new" },
): SavedRun {
  try {
    return savedRunRecord(value);
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    throw new Error(
      origin === "loaded"
        ? `Saved run for task ${taskId} is not a valid run record: ${error.message}; inspect the saved run, which is left untouched`
        : `The new run record for task ${taskId} is not valid: ${error.message}; nothing was saved`,
      { cause: error },
    );
  }
}

// Runs a run repository parser, reporting a shape failure as invalid metadata whose storage is retained.
function checkedRunRepository<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    throw new Error(
      `Run repository metadata is not valid: ${error.message}; storage retained`,
      { cause: error },
    );
  }
}

/** Checks the run repository metadata the engine is about to record, with the shape a saved run is loaded against. */
export function parseRunRepository(metadata: unknown): SavedRunRepository {
  return checkedRunRepository(() =>
    runRepositoryRecord(metadata, "runRepository"),
  );
}

/**
 * Checks recorded run repository metadata before it is reopened: the saved-run shape, and the starting commit, task
 * ref and task workspace the reopen reads. Loading a saved run does not require these; reopening it does.
 */
export function parseRecordedRunRepository(
  metadata: unknown,
): RecordedRunRepository {
  return checkedRunRepository(() =>
    recordedRunRepositoryRecord(metadata, "runRepository"),
  );
}
