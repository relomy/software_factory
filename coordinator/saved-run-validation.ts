// The saved-run file's shape, checked where the file is loaded. `SavedRun` is derived from `parseSavedRun` and from
// nothing else, so the type claims exactly what the parsers check: a field the engine reads is parsed here or it is
// `unknown`. A parser returns a copy that keeps every other field of the record as it was, so the on-disk format is
// unchanged and a run the coordinator wrote before still loads (no migration).

type Fields = Record<string, unknown>;
type Parse<T> = (value: unknown, at: string) => T;

// What a parser throws; the callers turn it into a refusal that names the task.
class SavedRunShapeError extends Error {}

function fail(at: string, expected: string): never {
  throw new SavedRunShapeError(`${at} must be ${expected}`);
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text: Parse<string> = (value, at) =>
  typeof value === "string" ? value : fail(at, "a string");

const flag: Parse<boolean> = (value, at) =>
  typeof value === "boolean" ? value : fail(at, "a boolean");

const count: Parse<number> = (value, at) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : fail(at, "a non-negative integer");

const fields: Parse<Fields> = (value, at) =>
  isFields(value) ? value : fail(at, "an object");

// The elements are parsed one by one, so the array is typed by what its parser returns.
function list<T>(value: unknown, at: string, parse: Parse<T>): T[] {
  if (!Array.isArray(value)) return fail(at, "an array");
  const items: readonly unknown[] = value;
  return items.map((item, index) => parse(item, `${at}[${index}]`));
}

const anything: Parse<unknown> = (value) => value;

// The checked fields over everything else the record holds. The unchecked remainder is kept as the record has it (so
// the on-disk format is unchanged) and typed `unknown`, which no code can use without checking it first. A record type
// that is open this way takes a new field of an event or an attempt; one that is not (`history`, `reviewedHeads`) is
// only ever written whole.
function open<T extends object>(record: Fields, checked: T): Fields & T {
  return { ...record, ...checked };
}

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
            attributedFailure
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

function publicationRecord(value: unknown, at: string) {
  const publication = fields(value, at);
  return open(publication, {
    ...(publication.pullRequest === undefined
      ? {}
      : { pullRequest: publication.pullRequest }),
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
    ...(run.currentPhase === undefined
      ? {}
      : { currentPhase: text(run.currentPhase, "currentPhase") }),
    ...(run.publication === undefined
      ? {}
      : { publication: publicationRecord(run.publication, "publication") }),
    ...(run.runRepository === undefined
      ? {}
      : {
          runRepository: runRepositoryRecord(
            run.runRepository,
            "runRepository"
          ),
        }),
    ...(run.hookBypass === undefined
      ? {}
      : { hookBypass: hookBypassRecord(run.hookBypass, "hookBypass") }),
    ...(run.executionConfig === undefined
      ? {}
      : {
          executionConfig: executionConfigRecord(
            run.executionConfig,
            "executionConfig"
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
            text
          ),
        }),
  });
}

/** The saved run as the engine reads it: what `parseSavedRun` returns, and nothing it did not check. */
export type SavedRun = ReturnType<typeof savedRunRecord>;

/** The run repository record of a saved run, as `parseRunRepository` checks it. */
export type SavedRunRepository = ReturnType<typeof runRepositoryRecord>;

/**
 * Checks a record against the shape the engine reads and returns it typed, refusing one that does not match. A
 * `loaded` record is one read from the saved-run file; a `new` one is the engine's own start of a run, built through
 * the same parsers so a fresh run has the type a resumed one has.
 */
export function parseSavedRun(
  value: unknown,
  { taskId, origin }: { taskId: string; origin: "loaded" | "new" }
): SavedRun {
  try {
    return savedRunRecord(value);
  } catch (error) {
    if (!(error instanceof SavedRunShapeError)) throw error;
    throw new Error(
      origin === "loaded"
        ? `Saved run for task ${taskId} is not a valid run record: ${error.message}; inspect the saved run, which is left untouched`
        : `The new run record for task ${taskId} is not valid: ${error.message}; nothing was saved`,
      { cause: error }
    );
  }
}

/** Checks the run repository metadata the engine is about to record, with the shape a saved run is loaded against. */
export function parseRunRepository(metadata: unknown): SavedRunRepository {
  try {
    return runRepositoryRecord(metadata, "runRepository");
  } catch (error) {
    if (!(error instanceof SavedRunShapeError)) throw error;
    throw new Error(
      `Run repository metadata is not valid: ${error.message}; storage retained`,
      { cause: error }
    );
  }
}
