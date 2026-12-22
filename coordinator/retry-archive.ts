import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { executionRun, TASK_ID } from "./execution-run.ts";
import {
  assertSavedActivityTarget,
  assertSourceAssociation,
  isSourceAssociation,
  type ActivityTarget,
} from "./activity.ts";
import { retryProblem, RetryRefusal } from "./retry.ts";
import { readRunOutcome, retryEligibilityOf } from "./run-outcome-read.ts";
import type { BigIntStats } from "node:fs";
import type { RetryCandidate, RetryTask } from "./retry.ts";
import { isMissing } from "./missing-file.ts";

/** The fields of a saved or archived record that name the run ids it has used. */
interface RunIdRecord {
  diagnosticsRunIds?: unknown;
  retryOf?: { runId?: unknown } | null;
  events?: Array<{
    type?: string;
    runId?: unknown;
    fromRunId?: unknown;
  } | null>;
}

type SavedRecord = RetryCandidate &
  RunIdRecord & { implementationReport?: { edited?: unknown } | null };

type SourceIssueArgument = Parameters<
  typeof assertSourceAssociation
>[0]["supplied"];

/** A file's bytes, read as a Buffer and used as its UTF-8 text: `JSON.parse`, `Buffer.from` and a hash take either. */
type FileText = Buffer & string;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STAGING =
  /^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;

function usedRunId(state: RunIdRecord, runId: string) {
  const matches = (id: unknown) =>
    typeof id === "string" && id.toLowerCase() === runId;
  return (
    (Array.isArray(state.diagnosticsRunIds) &&
      state.diagnosticsRunIds.some(matches)) ||
    matches(state.retryOf?.runId) ||
    (Array.isArray(state.events) &&
      state.events.some(
        (event) =>
          (event?.type === "diagnostics-linked" && matches(event.runId)) ||
          (event?.type === "retry" && matches(event.fromRunId)),
      ))
  );
}

async function privateArchiveDirectory(path: string, create: boolean) {
  if (create) await fs.mkdir(path, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(path).catch(ignoreMissing);
  if (!info && !create) return false;
  const owned = info?.isDirectory() && info.uid === process.getuid!();
  if (!owned || (info!.mode & 0o7777) !== 0o700)
    throw new Error(
      "Archive directory must be private and owned by the current user",
    );
  return true;
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (!isMissing(error)) throw error;
}

async function finishStaging(path: string, info: BigIntStats) {
  const directory = dirname(path);
  for (const name of await fs.readdir(directory)) {
    if (!STAGING.test(name)) continue;
    const stage = join(directory, name);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Find the sole staging entry for this inode.
    const entry = await fs.lstat(stage, { bigint: true }).catch(ignoreMissing);
    const sameFile = entry?.dev === info.dev && entry.ino === info.ino;
    if (sameFile && entry.nlink === 2n) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Remove only the matched staging entry.
      await fs.rm(stage, { force: true });
      return;
    }
  }
}

async function readArchive(path: string, expected?: Buffer) {
  await using file = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const info = await file.stat({ bigint: true });
  const unsafe =
    !info.isFile() ||
    info.uid !== BigInt(process.getuid!()) ||
    (info.mode & 0o7777n) !== 0o600n;
  const evidenceError =
    "Archive evidence must be a private regular file with one link";
  if (unsafe || (info.nlink !== 1n && !(expected && info.nlink === 2n)))
    throw new Error(evidenceError);
  const bytes = await file.readFile();
  if (info.nlink === 2n) {
    if (!expected!.equals(bytes)) throw new Error(evidenceError);
    await finishStaging(path, info);
    if ((await file.stat({ bigint: true })).nlink !== 1n)
      throw new Error(evidenceError);
  }
  return bytes;
}

async function archivedRunIdExists(
  stateDirectory: string,
  saved: SavedRecord,
  runId: string,
) {
  const { taskId } = saved;
  const currentId = executionRun(saved, taskId).runId;
  const root = join(stateDirectory, "archive");
  const directory = join(root, taskId!);
  if (!(await privateArchiveDirectory(root, false))) return false;
  if (!(await privateArchiveDirectory(directory, false))) return false;
  for (const name of await fs.readdir(directory)) {
    const archivedId = name.slice(0, -5);
    if (!name.endsWith(".json") || !UUID.test(archivedId)) continue;
    if (archivedId.toLowerCase() === runId) return true;
    // Publication replay validates the current run against the live bytes.
    if (archivedId === currentId) continue;
    const archived = JSON.parse(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read one archive at a time and stop on a match.
      (await readArchive(join(directory, name))) as FileText,
    ) as (RunIdRecord & { taskId?: unknown }) | null;
    if (
      archived?.taskId !== taskId ||
      executionRun(archived!, taskId).runId !== archivedId
    )
      throw new Error("Archive evidence does not match its task and run id");
    if (usedRunId(archived!, runId)) return true;
  }
  return false;
}

// The reason kind a retry basis implies, for `retryOf`: the eligible basis itself, or none when the record is not
// eligible. A `checks-failed` record saved before reason kinds derives its basis from the check facts.
function impliedReasonKind(saved: SavedRecord) {
  const eligibility = retryEligibilityOf(readRunOutcome(saved));
  return eligibility.retry === "eligible" ? eligibility.basis : null;
}

export async function archiveRetryCandidate({
  statePath,
  stateDirectory,
  taskId,
  suppliedSource,
  suppliedCheckout,
  suppliedTarget,
  diagnosticsRunId,
  task,
}: {
  statePath: string;
  stateDirectory: string;
  taskId: string;
  suppliedSource?: unknown;
  suppliedCheckout?: string;
  suppliedTarget?: ActivityTarget;
  diagnosticsRunId: string | undefined;
  task: RetryTask;
}) {
  const text = (await fs.readFile(statePath)) as FileText;
  const saved = JSON.parse(text) as SavedRecord;
  // The supplied source is the trusted request; it recovers an association a setup failure never saved.
  const trusted =
    isSourceAssociation(suppliedSource) && suppliedCheckout !== undefined
      ? {
          repo: suppliedSource.repo,
          issue: suppliedSource.issue,
          sourcePath: await fs.realpath(suppliedCheckout),
        }
      : undefined;
  const eligibility = retryProblem(saved, { task, trusted });
  if (eligibility.refusal) throw new RetryRefusal(eligibility);
  assertSourceAssociation({
    // `retryProblem` checked the saved association; the supplied one is unvalidated, so only the two issue fields are
    // cast.
    saved: saved.sourceAssociation as SourceIssueArgument,
    supplied: suppliedSource as SourceIssueArgument,
    taskId,
  });
  assertSavedActivityTarget(saved, suppliedTarget, taskId);
  if (typeof diagnosticsRunId !== "string" || !UUID.test(diagnosticsRunId))
    throw new Error("Retry requires a valid diagnostics run id");
  if (saved.taskId !== taskId)
    throw new Error("Saved record does not match the retry task id");
  const runId = diagnosticsRunId.toLowerCase();
  const reused =
    usedRunId(saved, runId) ||
    (await archivedRunIdExists(stateDirectory, saved, runId));
  if (reused) throw new Error("Retry requires a distinct diagnostics run id");
  const archived = await archiveEndedRecord({ stateDirectory, taskId, text });
  return {
    sourceAssociation:
      eligibility.recoveredAssociation ?? saved.sourceAssociation,
    retryOf: {
      runId: archived.runId,
      archivePath: archived.archivePath,
      digest: archived.digest,
      status: saved.status,
      reasonKind: impliedReasonKind(saved),
    },
    runNumber: (saved.runNumber ?? 1) + 1,
    event: {
      type: "retry",
      fromRunId: archived.runId,
      basis: eligibility.basis,
      previousImplementationEdited: saved.implementationReport?.edited === true,
      at: new Date().toISOString(),
    },
  };
}

export async function archiveEndedRecord({
  stateDirectory,
  taskId,
  text,
}: {
  stateDirectory: string;
  taskId: string;
  text: string;
}) {
  const state = JSON.parse(text) as SavedRecord;
  const runId = executionRun(state, taskId).runId;
  const validTask = TASK_ID.test(taskId) && state.taskId === taskId;
  if (!validTask || !UUID.test(runId ?? ""))
    throw new Error("Cannot archive a record without a valid task and run id");
  const digest = createHash("sha256").update(text).digest("hex");
  const archiveRoot = join(stateDirectory, "archive");
  const directory = join(archiveRoot, taskId);
  const archivePath = join("archive", taskId, `${runId}.json`);
  const path = join(stateDirectory, archivePath);
  await privateArchiveDirectory(archiveRoot, true);
  await privateArchiveDirectory(directory, true);
  const temporaryPath = join(directory, `.${randomUUID()}.tmp`);
  const file = await fs.open(temporaryPath, "wx", 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    try {
      // A hard link publishes the completed file in one operation and refuses an existing destination.
      await fs.link(temporaryPath, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const expected = Buffer.from(text);
      if (!expected.equals(await readArchive(path, expected)))
        throw new Error(
          `Archive already exists with different content: ${archivePath}`,
          { cause: error },
        );
    }
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
  return { runId, archivePath, digest };
}
