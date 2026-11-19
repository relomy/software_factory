import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  operatorAbandonment,
  publicationIntent,
} from "./recovery-classification.mjs";
import { executionRun, TASK_ID } from "./execution-run.mjs";
import { assertSourceAssociation } from "./activity.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const REFUSALS = new Set([
  "running",
  "human-review",
  "published",
  "abandoned",
  "cleanup-unconfirmed",
  "not-retryable",
  "unavailable-record",
]);

function refusal(code, message) {
  if (!REFUSALS.has(code)) throw new Error(`Unknown retry refusal: ${code}`);
  return { refusal: code, message };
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
    !state?.sourceAssociation ||
    state?.runRepository?.status !== "initialized"
  )
    return refusal(
      "unavailable-record",
      "Retry requires an initialized engine record with a saved source association"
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
    const attribution = state.checkAttempts?.at(-1)?.attribution;
    if (
      Array.isArray(attribution) &&
      attribution.length > 0 &&
      attribution.every((item) => item.attribution === "pre-existing")
    )
      return { basis: "pre-existing" };
  }
  if (
    status === "checks-failed" &&
    state.failedStage === "setup" &&
    state.setupFailure &&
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

export async function archiveRetryCandidate({
  statePath,
  stateDirectory,
  taskId,
  suppliedSource,
}) {
  const text = await readFile(statePath, "utf8");
  const saved = JSON.parse(text);
  assertSourceAssociation({
    saved: saved.sourceAssociation,
    supplied: suppliedSource,
    taskId,
  });
  const eligibility = retryProblem(saved);
  if (eligibility.refusal) throw new Error(eligibility.message);
  const archived = await archiveEndedRecord({ stateDirectory, taskId, text });
  return {
    sourceAssociation: saved.sourceAssociation,
    retryOf: {
      runId: archived.runId,
      archivePath: archived.archivePath,
      digest: archived.digest,
      status: saved.status,
      reasonKind: saved.reasonKind ?? null,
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
  await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
  await chmod(archiveRoot, 0o700);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  try {
    await writeFile(path, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex") !== digest
    )
      throw new Error(
        `Archive already exists with different content: ${relative(resolve(stateDirectory), path)}`,
        { cause: error }
      );
    await chmod(path, 0o600);
  }
  return {
    runId,
    archivePath: relative(resolve(stateDirectory), path),
    digest,
  };
}
