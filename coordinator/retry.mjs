import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  operatorAbandonment,
  publicationIntent,
} from "./recovery-classification.mjs";
import { executionRun, TASK_ID } from "./execution-run.mjs";
import { assertSourceAssociation, isSourceAssociation } from "./activity.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const COMMIT = /^[0-9a-f]{40}$/u;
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
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info && !create) return false;
  if (
    !info?.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o7777) !== 0o700
  )
    throw new Error(
      "Archive directory must be private and owned by the current user"
    );
  return true;
}

async function readArchive(path) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid() ||
      (info.mode & 0o7777) !== 0o600
    )
      throw new Error(
        "Archive evidence must be a private regular file with one link"
      );
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function archivedRunIdExists(stateDirectory, taskId, runId) {
  const root = join(stateDirectory, "archive");
  const directory = join(root, taskId);
  if (
    !(await privateArchiveDirectory(root, false)) ||
    !(await privateArchiveDirectory(directory, false))
  )
    return false;

  for (const name of await readdir(directory)) {
    const archivedId = name.slice(0, -5);
    if (!name.endsWith(".json") || !UUID.test(archivedId)) continue;
    if (archivedId.toLowerCase() === runId) return true;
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
  const text = await readFile(statePath);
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
  if (
    usedRunId(saved, runId) ||
    (await archivedRunIdExists(stateDirectory, taskId, runId))
  )
    throw new Error("Retry requires a distinct diagnostics run id");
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
  if (
    !TASK_ID.test(taskId) ||
    state.taskId !== taskId ||
    !UUID.test(runId ?? "")
  )
    throw new Error("Cannot archive a record without a valid task and run id");
  const digest = createHash("sha256").update(text).digest("hex");
  const archiveRoot = join(resolve(stateDirectory), "archive");
  const directory = join(archiveRoot, taskId);
  const path = join(directory, `${runId}.json`);
  await privateArchiveDirectory(archiveRoot, true);
  await privateArchiveDirectory(directory, true);
  const temporaryPath = join(directory, `.${randomUUID()}.tmp`);
  const file = await open(temporaryPath, "wx", 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    try {
      // A hard link publishes the completed file in one operation and refuses an existing destination.
      await link(temporaryPath, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (
        createHash("sha256")
          .update(await readArchive(path))
          .digest("hex") !== digest
      )
        throw new Error(
          `Archive already exists with different content: ${relative(resolve(stateDirectory), path)}`,
          { cause: error }
        );
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return {
    runId,
    archivePath: relative(resolve(stateDirectory), path),
    digest,
  };
}
