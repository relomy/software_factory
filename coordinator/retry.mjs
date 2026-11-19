import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  operatorAbandonment,
  publicationIntent,
} from "./recovery-classification.mjs";
import { executionRun, TASK_ID } from "./execution-run.mjs";
import { assertSourceAssociation, isSourceAssociation } from "./activity.mjs";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const COMMIT = /^[0-9a-f]{40}$/u;
const STAGING =
  /^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;
function refusal(code, message) {
  return { refusal: code, message };
}

function isSetupFailure(failure, startingCommit) {
  const { command, output, commit, timedOut, exitCode, timeoutMs } =
    failure ?? {};
  if (
    typeof command !== "string" ||
    !command.trim() ||
    typeof output !== "string" ||
    commit !== startingCommit
  )
    return false;
  if (timedOut === true)
    return exitCode === null && Number.isFinite(timeoutMs) && timeoutMs > 0;
  return (
    timedOut === false &&
    Number.isInteger(exitCode) &&
    exitCode !== 0 &&
    timeoutMs === undefined
  );
}

export function retryProblem(state) {
  const status = state?.status;
  if (status === "running")
    return refusal("running", "A running record cannot be retried");
  if (status === "human-review")
    return refusal("human-review", "A completed run cannot be retried");
  if (status === "published")
    return refusal("published", "A published run cannot be retried");
  if (state?.cleanupError)
    return refusal(
      "cleanup-unconfirmed",
      "Execution termination is unconfirmed"
    );
  if (operatorAbandonment(state))
    return refusal("abandoned", "An abandoned record cannot be retried");
  if (
    state?.kind === "explore" ||
    !isSourceAssociation(state?.sourceAssociation) ||
    state?.runRepository?.status !== "initialized"
  )
    return refusal(
      "unavailable-record",
      "Retry requires an initialized engine record with a saved source association"
    );
  if (
    !Array.isArray(state.events) ||
    state.events.some((item) => typeof item?.type !== "string") ||
    (state.history !== undefined &&
      (!Array.isArray(state.history) ||
        state.history.some((item) => typeof item?.phase !== "string")))
  )
    return refusal(
      "unavailable-record",
      "Retry requires valid saved events and history"
    );
  if (
    !TASK_ID.test(state?.taskId ?? "") ||
    !UUID.test(executionRun(state, state.taskId).runId ?? "")
  )
    return refusal("unavailable-record", "Retry requires a valid saved run id");
  if (
    state?.sourceGitDiff ||
    publicationIntent(state) ||
    state?.publication ||
    state?.pullRequestReview ||
    state?.history?.some((item) => item.phase === "review")
  )
    return refusal(
      "not-retryable",
      "The saved record has source changes or publication activity"
    );
  if (status === "needs-human" && state.reasonKind === "question")
    return { basis: "question" };
  if (status === "checks-failed" && !state.failedStage) {
    const attribution = Array.isArray(state.checkAttempts)
      ? state.checkAttempts.at(-1)?.attribution
      : undefined;
    if (
      Array.isArray(attribution) &&
      attribution.length > 0 &&
      attribution.every((item) => item?.attribution === "pre-existing")
    )
      return { basis: "pre-existing" };
  }
  if (
    status === "checks-failed" &&
    state.failedStage === "setup" &&
    isSetupFailure(state.setupFailure, state.startingCommit) &&
    typeof state.startingCommit === "string" &&
    COMMIT.test(state.startingCommit) &&
    state.currentHead === state.startingCommit &&
    !state.history?.some(
      (item) => item.phase === "implementation" && item.status === "completed"
    )
  )
    return { basis: "setup" };
  return refusal(
    "not-retryable",
    `Saved status ${status ?? "unknown"} is not retryable`
  );
}

function usedRunId(state, runId) {
  const matches = (id) => typeof id === "string" && id.toLowerCase() === runId;
  return (
    (Array.isArray(state.diagnosticsRunIds) &&
      state.diagnosticsRunIds.some(matches)) ||
    matches(state.retryOf?.runId) ||
    (Array.isArray(state.events) &&
      state.events.some(
        (event) =>
          (event?.type === "diagnostics-linked" && matches(event.runId)) ||
          (event?.type === "retry" && matches(event.fromRunId))
      ))
  );
}

async function privateArchiveDirectory(path, create) {
  if (create) await fs.mkdir(path, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(path).catch(ignoreMissing);
  if (!info && !create) return false;
  const owned = info?.isDirectory() && info.uid === process.getuid();
  if (!owned || (info.mode & 0o7777) !== 0o700)
    throw new Error(
      "Archive directory must be private and owned by the current user"
    );
  return true;
}

function ignoreMissing(error) {
  if (error.code !== "ENOENT") throw error;
}

async function finishStaging(path, info) {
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

async function readArchive(path, expected) {
  await using file = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  const info = await file.stat({ bigint: true });
  const unsafe =
    !info.isFile() ||
    info.uid !== BigInt(process.getuid()) ||
    (info.mode & 0o7777n) !== 0o600n;
  const evidenceError =
    "Archive evidence must be a private regular file with one link";
  if (unsafe || (info.nlink !== 1n && !(expected && info.nlink === 2n)))
    throw new Error(evidenceError);
  const bytes = await file.readFile();
  if (info.nlink === 2n) {
    if (!expected.equals(bytes)) throw new Error(evidenceError);
    await finishStaging(path, info);
    if ((await file.stat({ bigint: true })).nlink !== 1n)
      throw new Error(evidenceError);
  }
  return bytes;
}

async function archivedRunIdExists(stateDirectory, saved, runId) {
  const { taskId } = saved;
  const currentId = executionRun(saved, taskId).runId;
  const root = join(stateDirectory, "archive");
  const directory = join(root, taskId);
  if (!(await privateArchiveDirectory(root, false))) return false;
  if (!(await privateArchiveDirectory(directory, false))) return false;
  for (const name of await fs.readdir(directory)) {
    const archivedId = name.slice(0, -5);
    if (!name.endsWith(".json") || !UUID.test(archivedId)) continue;
    if (archivedId.toLowerCase() === runId) return true;
    // Publication replay validates the current run against the live bytes.
    if (archivedId === currentId) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Read one archive at a time and stop on a match.
    const archived = JSON.parse(await readArchive(join(directory, name)));
    if (
      archived?.taskId !== taskId ||
      executionRun(archived, taskId).runId !== archivedId
    )
      throw new Error("Archive evidence does not match its task and run id");
    if (usedRunId(archived, runId)) return true;
  }
  return false;
}

export async function archiveRetryCandidate({
  statePath,
  stateDirectory,
  taskId,
  suppliedSource,
  diagnosticsRunId,
}) {
  const text = await fs.readFile(statePath);
  const saved = JSON.parse(text);
  const eligibility = retryProblem(saved);
  if (eligibility.refusal) throw new Error(eligibility.message);
  assertSourceAssociation({
    saved: saved.sourceAssociation,
    supplied: suppliedSource,
    taskId,
  });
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
    sourceAssociation: saved.sourceAssociation,
    retryOf: {
      runId: archived.runId,
      archivePath: archived.archivePath,
      digest: archived.digest,
      status: saved.status,
      reasonKind: saved.status === "needs-human" ? saved.reasonKind : null,
    },
    runNumber: (saved.runNumber ?? 1) + 1,
    event: {
      type: "retry",
      fromRunId: archived.runId,
      basis: eligibility.basis,
      at: new Date().toISOString(),
    },
  };
}

export async function archiveEndedRecord({ stateDirectory, taskId, text }) {
  const state = JSON.parse(text);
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
      if (error.code !== "EEXIST") throw error;
      const expected = Buffer.from(text);
      if (!expected.equals(await readArchive(path, expected)))
        throw new Error(
          `Archive already exists with different content: ${archivePath}`,
          { cause: error }
        );
    }
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
  return { runId, archivePath, digest };
}
