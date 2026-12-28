// What the saved records of a state directory say: which runs exist, whether each is settled and published, and whether
// its task's cache may go. Private to `prune.ts`; it reads the engine's saves and decides nothing about git or the disk.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isMissing } from "./missing-file.ts";
import { recordKind } from "./execution-run.ts";
import type { ExecutionRecord } from "./execution-run.ts";
import {
  classifyRecovery,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import type { RecoveryState } from "./recovery-classification.ts";
import { isSourceAssociation } from "./activity.ts";
import { issueTaskId } from "./issue-task.ts";
import { readRunOutcome, retryEligibilityOf } from "./run-outcome-read.ts";
import type { RecordedRunRepository } from "./saved-run-validation.ts";

// A saved record of one task, current or archived. The files are the engine's own saves: `<task>.json` is written by
// `runTask` (`statePath`, engine.ts) and `archive/<task>/<runId>.json` by the retry archive (`archivePath`,
// retry-archive.ts); the task id is the file name, as there. The fields read are the ones the writer's types name:
// `RecoveryState` (recovery-classification.ts: status, publication, cleanupError, publicationNeedsAttention, the head),
// `ExecutionRecord` (execution-run.ts: kind) and `RecordedRunRepository` (saved-run-validation.ts: repositoryPath,
// taskRef), plus the Explore record's finalEndedAt, terminationReason, publication status and errors. A saved file is
// still untrusted input, so every field is checked where it is used.
export interface SavedRecord {
  taskId: string;
  record: RecoveryState &
    ExecutionRecord & {
      runRepository?: Partial<RecordedRunRepository>;
      finishedAt?: unknown;
      finalEndedAt?: unknown;
      terminationReason?: unknown;
      // An Explore record's own publication and errors.
      publication?: { status?: unknown };
      repositoryError?: unknown;
      error?: unknown;
    };
}

// What the records say about a state directory: every readable record, and the tasks with a record that is not.
export interface Records {
  saved: SavedRecord[];
  unreadableTasks: Set<string>;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function listNames(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (isMissing(error, { notADirectory: true })) return [];
    throw error;
  }
}

// Adds one record file to `records`; a file that is not a JSON object marks its task unreadable instead.
async function readInto(records: Records, path: string, taskId: string) {
  try {
    const record = await readJson(path);
    if (typeof record !== "object" || record === null)
      throw new Error("not an object");
    records.saved.push({ taskId, record });
  } catch {
    records.unreadableTasks.add(taskId);
  }
}

// Reads every record of the layout above.
export async function loadRecords(stateDirectory: string): Promise<Records> {
  const records: Records = { saved: [], unreadableTasks: new Set() };
  for (const name of await listNames(stateDirectory))
    if (name.endsWith(".json"))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read one record at a time.
      await readInto(records, join(stateDirectory, name), name.slice(0, -5));
  const archive = join(stateDirectory, "archive");
  for (const task of await listNames(archive))
    for (const name of await listNames(join(archive, task)))
      if (name.endsWith(".json"))
        // oxlint-disable-next-line eslint/no-await-in-loop -- Read one record at a time.
        await readInto(records, join(archive, task, name), task);
  return records;
}

// The records of one task: its archived records from disk and the run's own saved state, the one a run holds in memory.
export async function loadTaskRecords(
  stateDirectory: string,
  taskId: string,
  state: SavedRecord["record"],
): Promise<Records> {
  const records: Records = {
    saved: [{ taskId, record: state }],
    unreadableTasks: new Set(),
  };
  const archive = join(stateDirectory, "archive", taskId);
  for (const name of await listNames(archive))
    if (name.endsWith(".json"))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read one record at a time.
      await readInto(records, join(archive, name), taskId);
  return records;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// How long after its end an unsuccessful run keeps its dependency output, and a successful run its temp folders.
const CUTOFF_MS = 5 * DAY_MS;
// Why a run is too young to go: it has to be older than the cutoff.
const YOUNG_END = `${CUTOFF_MS / DAY_MS} days ago or less`;

/**
 * Whether `--resume-checks` can accept this record: only a task-file run (`run --task`). An `--issue` run refuses it
 * and recovers by Retry in a new run directory, and a review run cannot be resumed. An `--issue` run is one whose task
 * id is `issueTaskId` of its saved source association (with or without `--no-writers`); a record that cannot be
 * classified is taken to be resumable.
 */
function resumableAtChecks({ record, taskId }: SavedRecord) {
  if (record.pullRequestReview) return false;
  const source = record.sourceAssociation;
  if (!isSourceAssociation(source)) return true;
  const repo = source.repo.replaceAll("/", "-");
  return ![false, true].some(
    (noWriters) => issueTaskId(repo, source.issue, { noWriters }) === taskId,
  );
}

// A record that may still resume or recover, so its task's cache stays. `narrowed` (a prune run, as opposed to the end
// of a run) holds a checks-failed or interrupted record only when `--resume-checks` can accept it.
function cacheHoldReason(
  saved: SavedRecord,
  narrowed: boolean,
): string | undefined {
  const { record } = saved;
  if (record.cleanupError) return "a record holds a cleanup error";
  const outcome = readRunOutcome(record);
  if (outcome.status === "running") return "a record is running";
  const resumable = !narrowed || resumableAtChecks(saved);
  if (outcome.status === "checks-failed" && resumable)
    return "a record is checks-failed";
  if (classifyRecovery(record).interrupted && resumable)
    return "a record is interrupted and resumable at checks";
  if (publicationRecoveryProblem(record) === undefined)
    return "a record has unfinished publication recovery";
  return undefined;
}

// The form every writer of an end time uses (`Date.prototype.toISOString`); `Date.parse` alone also reads "0" as a date.
const SAVED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

// A saved time in milliseconds; undefined when absent or not in that form.
function parsedTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !SAVED_TIME.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

// Whether an Explore run ended (its termination reason is saved) while its `finalEndedAt` does not parse: it is over,
// but no end time says when.
function exploreEndedWithoutTime(record: SavedRecord["record"]) {
  const { finalEndedAt, terminationReason } = record;
  return (
    recordKind(record) === "explore" &&
    terminationReason !== null &&
    terminationReason !== undefined &&
    parsedTime(finalEndedAt) === undefined
  );
}

// Why an Explore run's end is not a success, apart from its end time: a normal end, no recorded error of any kind, and a
// published report. An inconclusive investigation still ends normally.
function exploreOutcomeReason(record: SavedRecord["record"]) {
  const { terminationReason, publication } = record;
  if (terminationReason !== "normal")
    return `Explore run ended ${String(terminationReason)}`;
  const { cleanupError, repositoryError, error } = record;
  if (cleanupError) return "Explore run has a cleanup error";
  if (repositoryError) return "Explore run has a repository error";
  if (error) return "Explore run has an error";
  if (publication?.status !== "published")
    return "Explore report is not published";
  return undefined;
}

// Why an Explore run is not successfully finished, the one definition of that: a saved `finalEndedAt` that parses (a
// legacy record without one is not finished), then `exploreOutcomeReason`.
function exploreSkipReason(record: SavedRecord["record"]): string | undefined {
  if (parsedTime(record.finalEndedAt) === undefined)
    return "Explore run has not finished";
  return exploreOutcomeReason(record);
}

// The first reason a record's run is not settled, published and eligible; its git state is judged separately.
export function recordSkipReason(
  record: SavedRecord["record"],
): string | undefined {
  if (recordKind(record) === "explore") return exploreSkipReason(record);
  const outcome = readRunOutcome(record);
  switch (outcome.status) {
    case "human-review":
    case "published":
      break;
    case "unrecognized":
      return "unrecognized status";
    case "legacy":
      return `status ${outcome.was}`;
    default:
      return `status ${outcome.status}`;
  }
  if (outcome.status === "human-review") {
    if (publicationRecoveryProblem(record) === undefined)
      return "publication recovery is eligible";
    if (record.publicationNeedsAttention) return "publication needs attention";
  }
  if (record.cleanupError) return "cleanup error";
  const publication = record.publication;
  if (
    !publication?.pullRequest ||
    publication.commit !== record.runRepository?.currentHead
  )
    return "unpublished";
  return undefined;
}

// Why a prune run holds a task for an unsuccessful record that is not past the cutoff, whether or not that record names
// a run repository.
function youngEndReason(saved: SavedRecord, now: number) {
  if (!unsuccessfulEnd(saved)) return undefined;
  const end = recordEnd(saved.record);
  if (end === undefined)
    return "a record ended unsuccessfully with no usable end time";
  return now - end > CUTOFF_MS
    ? undefined
    : `a record ended unsuccessfully ${YOUNG_END}`;
}

export function cacheHold(task: string, records: Records, now?: number) {
  if (records.unreadableTasks.has(task))
    return `a record of ${task} cannot be read`;
  for (const saved of records.saved)
    if (saved.taskId === task) {
      const reason =
        cacheHoldReason(saved, now !== undefined) ??
        (now === undefined ? undefined : youngEndReason(saved, now));
      if (reason) return `${task}: ${reason}`;
    }
  return undefined;
}

// A retry-eligible end that nothing can resume (`cacheHoldReason`): its cache is regenerable by the retry's new run.
export function retiredEnd(saved: SavedRecord) {
  const { record } = saved;
  return (
    recordKind(record) !== "explore" &&
    retryEligibilityOf(readRunOutcome(record)).retry === "eligible" &&
    cacheHoldReason(saved, false) === undefined
  );
}

// The end time of a record in milliseconds: `finishedAt` of an engine or review record, `finalEndedAt` of an Explore
// record (the writers are `finish`, run-outcome.ts, and the Explore final save); undefined when absent or unparsable.
function recordEnd(record: SavedRecord["record"]): number | undefined {
  const { finishedAt, finalEndedAt } = record;
  return parsedTime(
    recordKind(record) === "explore" ? finalEndedAt : finishedAt,
  );
}

// The latest end among the records naming one run directory; undefined when any of them has no usable end time.
function latestEnd(saved: SavedRecord[]): number | undefined {
  const ends = saved.map(({ record }) => recordEnd(record));
  return ends.every((end) => end !== undefined) ? Math.max(...ends) : undefined;
}

// A run that ended well: a published engine run, a review run that ended `human-review`, or a successfully finished
// Explore run.
function endedSuccessfully(record: SavedRecord["record"]) {
  if (recordKind(record) === "explore")
    return exploreSkipReason(record) === undefined;
  if (recordSkipReason(record) === undefined) return true;
  return (
    readRunOutcome(record).status === "human-review" &&
    Boolean(record.pullRequestReview) &&
    !record.cleanupError
  );
}

const UNSUCCESSFUL = new Set(["failed", "checks-failed", "needs-human"]);

// Whether the record is an unsuccessful end (failed, checks-failed or needs-human, or an Explore run that ended without
// finishing successfully), and the reason it holds its run if it does: a cleanup error, eligible publication recovery,
// or a checks-failed or interrupted record that `--resume-checks` can accept.
function unsuccessfulEnd(saved: SavedRecord): { hold?: string } | undefined {
  const { record } = saved;
  if (recordKind(record) === "explore") {
    const timed = parsedTime(record.finalEndedAt) !== undefined;
    // An Explore run with no end time that is not over (no termination reason yet) is still running: nothing is judged.
    if (
      endedSuccessfully(record) ||
      !(timed || exploreEndedWithoutTime(record))
    )
      return undefined;
    return record.cleanupError ? { hold: exploreSkipReason(record) } : {};
  }
  const outcome = readRunOutcome(record);
  if (!UNSUCCESSFUL.has(outcome.status)) return undefined;
  if (record.cleanupError) return { hold: "cleanup error" };
  if (publicationRecoveryProblem(record) === undefined)
    return { hold: "publication recovery is eligible" };
  if (resumableAtChecks(saved)) {
    if (outcome.status === "checks-failed")
      return { hold: "status checks-failed, which --resume-checks can accept" };
    if (classifyRecovery(record).interrupted)
      return { hold: "interrupted, which --resume-checks can accept" };
  }
  return {};
}

/** Whether any record of a run directory is an unsuccessful end, which a prune run selects by age and not by git state. */
export const endedUnsuccessfully = (saved: SavedRecord[]) =>
  saved.some((item) => unsuccessfulEnd(item));

/**
 * Why the dependency output of the run directory these records name stays, or undefined when it goes. Without `now` (the
 * end of a run) that is `recordSkipReason` of each record. With it (a prune run) an unsuccessful end is selected too,
 * once it is older than the cutoff.
 */
export function dependencySkipReason(
  saved: SavedRecord[],
  now?: number,
): string | undefined {
  let unsuccessful: string | undefined;
  for (const item of saved) {
    const end = now === undefined ? undefined : unsuccessfulEnd(item);
    if (end?.hold) return end.hold;
    const reason = recordSkipReason(item.record);
    if (reason && !end) return reason;
    unsuccessful ??= end ? reason : undefined;
  }
  if (unsuccessful === undefined || now === undefined) return undefined;
  const ended = latestEnd(saved);
  if (ended === undefined) return "no usable end time";
  return now - ended > CUTOFF_MS
    ? undefined
    : `${unsuccessful}; ended ${YOUNG_END}`;
}

/** What the temp-folder rule says of the run directory these records name: `due`, or why it is not (`skipped`, when to be told). */
export function temporaryOutputDue(
  saved: SavedRecord[],
  now: number,
): { due: boolean; skipped?: string } {
  // An Explore run that ended well but has no usable end time is named below, not taken for a run still going.
  if (
    !saved.every(
      ({ record }) =>
        endedSuccessfully(record) ||
        (exploreEndedWithoutTime(record) &&
          exploreOutcomeReason(record) === undefined),
    )
  )
    return { due: false };
  const ended = latestEnd(saved);
  if (ended === undefined) return { due: false, skipped: "no usable end time" };
  return { due: now - ended > CUTOFF_MS };
}

/**
 * Why the checkout of the run directory these records name is not due for removal, or undefined when it is: every record
 * is a successful end (a published engine run, a review run that ended `human-review`, a finished Explore run, so nothing
 * can resume, recover or publish it) and the latest end is older than the cutoff, the temp-folder rule's own test.
 */
export function checkoutNotDueReason(
  saved: SavedRecord[],
  now: number,
): string | undefined {
  const { due, skipped } = temporaryOutputDue(saved, now);
  if (due) return undefined;
  if (skipped) return skipped;
  return saved.every(({ record }) => endedSuccessfully(record))
    ? `the run ended ${YOUNG_END}`
    : "the run did not end successfully";
}

/**
 * The commits these records call published (`publication.commit`, with its pull request, as `recordSkipReason` reads it)
 * and the starting commits of the runs they describe.
 */
export function recordedCommits(saved: SavedRecord[]) {
  const published: string[] = [];
  const started: string[] = [];
  for (const { record } of saved) {
    const { publication, runRepository } = record;
    if (publication?.pullRequest && typeof publication.commit === "string")
      published.push(publication.commit);
    if (typeof runRepository?.startingCommit === "string")
      started.push(runRepository.startingCommit);
  }
  return { published, started };
}
