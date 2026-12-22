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
import { readRunOutcome, retryEligibilityOf } from "./run-outcome-read.ts";
import type { RecordedRunRepository } from "./saved-run-validation.ts";

// A saved record of one task, current or archived. The files are the engine's own saves: `<task>.json` is written by
// `runTask` (`statePath`, engine.ts) and `archive/<task>/<runId>.json` by the retry archive (`archivePath`,
// retry-archive.ts); the task id is the file name, as there. The fields read are the ones the writer's types name:
// `RecoveryState` (recovery-classification.ts: status, publication, cleanupError, publicationNeedsAttention, the head),
// `ExecutionRecord` (execution-run.ts: kind) and `RecordedRunRepository` (saved-run-validation.ts: repositoryPath,
// taskRef). A saved file is still untrusted input, so every field is checked where it is used.
export interface SavedRecord {
  taskId: string;
  record: RecoveryState &
    ExecutionRecord & { runRepository?: Partial<RecordedRunRepository> };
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

// A record that may still resume or recover, so its task's cache stays.
function cacheHoldReason(record: SavedRecord["record"]): string | undefined {
  if (record.cleanupError) return "a record holds a cleanup error";
  const outcome = readRunOutcome(record);
  if (outcome.status === "running" || outcome.status === "checks-failed")
    return `a record is ${outcome.status}`;
  if (classifyRecovery(record).interrupted)
    return "a record is interrupted and resumable at checks";
  if (publicationRecoveryProblem(record) === undefined)
    return "a record has unfinished publication recovery";
  return undefined;
}

// Why an Explore run is not successfully finished, the one definition of that: a saved `finalEndedAt` that parses (a
// legacy record without one is not finished), a normal end, no recorded error of any kind, and a published report. An
// inconclusive investigation still ends normally.
function exploreSkipReason(record: SavedRecord["record"]): string | undefined {
  const { finalEndedAt, terminationReason, publication } = record as {
    finalEndedAt?: unknown;
    terminationReason?: unknown;
    publication?: { status?: unknown };
  };
  if (
    typeof finalEndedAt !== "string" ||
    !Number.isFinite(Date.parse(finalEndedAt))
  )
    return "Explore run has not finished";
  if (terminationReason !== "normal")
    return `Explore run ended ${String(terminationReason)}`;
  const { cleanupError, repositoryError, error } = record as Record<
    string,
    unknown
  >;
  if (cleanupError) return "Explore run has a cleanup error";
  if (repositoryError) return "Explore run has a repository error";
  if (error) return "Explore run has an error";
  if (publication?.status !== "published")
    return "Explore report is not published";
  return undefined;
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

export function cacheHold(task: string, records: Records) {
  if (records.unreadableTasks.has(task))
    return `a record of ${task} cannot be read`;
  for (const saved of records.saved)
    if (saved.taskId === task) {
      const reason = cacheHoldReason(saved.record);
      if (reason) return `${task}: ${reason}`;
    }
  return undefined;
}

// A retry-eligible end that nothing can resume (`cacheHoldReason`): its cache is regenerable by the retry's new run.
export function retiredEnd(record: SavedRecord["record"]) {
  return (
    recordKind(record) !== "explore" &&
    retryEligibilityOf(readRunOutcome(record)).retry === "eligible" &&
    cacheHoldReason(record) === undefined
  );
}
