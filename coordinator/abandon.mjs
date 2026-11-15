import { createHash, randomUUID } from "node:crypto";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  acquireLease,
  defaultStateDirectory,
  operatorAbandonment,
  releaseLease,
} from "./engine.mjs";

const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const TEXT_LIMIT = 2000;
const ATTESTATION =
  "The operator attests that the selected coordinator and its descendant and sandbox work have stopped.";

export const ABANDON_USAGE =
  "Usage: node coordinator/cli.mjs abandon --task-id <id> --reason <text> --evidence <reference> --attest-stopped --expected-digest <sha256 from status> [--expected-run-id <id from status>] [--state-dir <path>]";

export function contentDigest(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The execution a saved record describes, from the identity the record already carries: an engine record's
 * last diagnostics-linked run, or an Explore record's own run id. `runId` is null when neither is available.
 */
export function executionRun(state, taskId) {
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const links = (Array.isArray(state.events) ? state.events : []).filter(
    (event) => event?.type === "diagnostics-linked"
  );
  const last = ids.at(-1);
  if (
    typeof last === "string" &&
    last.length > 0 &&
    links.at(-1)?.runId === last &&
    ids.filter((id) => id === last).length === 1
  )
    return {
      runId: last,
      provenance: "last diagnostics-linked state execution",
    };
  if (
    state.kind === "explore" &&
    typeof state.runId === "string" &&
    state.runId.length > 0 &&
    state.runId === taskId
  )
    return { runId: state.runId, provenance: "explicit Explore state run ID" };
  return { runId: null, provenance: "unknown" };
}

// One temporary file renamed over the record: a failed save leaves the previous record intact.
export async function saveRecordAtomically(path, contents) {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, contents, { mode: 0o600, flag: "wx" });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function requireText(value, name) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > TEXT_LIMIT
  )
    throw new Error(
      `Abandonment requires a nonempty ${name} of at most ${TEXT_LIMIT} characters`
    );
  return value.trim();
}

/**
 * Locally retires one retained execution without touching GitHub, models, reporters, publication or storage.
 * The selected record's outcome is kept; a running engine record becomes the existing `failed`, and an
 * Explore record with no termination becomes the existing `interrupted`. The operator decision is one
 * appended `operator-abandoned` event saved together with the end facts in a single atomic write.
 * Any existing lease refuses the command: it never takes one over.
 */
export async function abandonExecution({
  stateDirectory = defaultStateDirectory(),
  taskId,
  reason,
  evidence,
  attestStopped,
  expectedDigest,
  expectedRunId,
  now = () => new Date(),
  save = saveRecordAtomically,
}) {
  if (typeof taskId !== "string" || !TASK_ID.test(taskId))
    throw new Error("Abandonment requires a valid --task-id");
  const operatorReason = requireText(reason, "reason");
  const evidenceReference = requireText(evidence, "evidence reference");
  if (attestStopped !== true)
    throw new Error(
      "Abandonment requires the explicit attestation that the selected coordinator and its descendant and sandbox work stopped"
    );
  if (typeof expectedDigest !== "string" || !SHA256.test(expectedDigest))
    throw new Error(
      "Abandonment requires the expected content digest of the selected saved record (shown by status)"
    );
  const directory = resolve(stateDirectory);
  // The command's own owner name: the lease it holds is never the selected execution's old lease.
  const owner = `abandon-${taskId}`;
  let lock;
  try {
    lock = await acquireLease(directory, owner);
  } catch (error) {
    if (error?.code === "ENOENT")
      throw new Error(`State directory ${directory} does not exist`);
    throw error;
  }
  try {
    const statePath = join(directory, `${taskId}.json`);
    let raw;
    try {
      raw = await readFile(statePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT")
        throw new Error(`No saved state record exists for task ${taskId}`);
      throw error;
    }
    const digest = contentDigest(raw);
    if (digest !== expectedDigest)
      throw new Error(
        `The saved record for task ${taskId} changed since it was inspected (digest ${digest}); inspect it again`
      );
    let state;
    try {
      state = JSON.parse(raw);
    } catch {
      throw new Error(`The saved record for task ${taskId} cannot be parsed`);
    }
    if (!state || typeof state !== "object" || Array.isArray(state))
      throw new Error(`The saved record for task ${taskId} is not an object`);
    if (state.taskId !== taskId)
      throw new Error(
        `The saved record's task identity does not match task ${taskId}`
      );
    const kind =
      state.kind === "explore"
        ? "explore"
        : state.kind === undefined && typeof state.status === "string"
          ? "engine"
          : undefined;
    if (!kind)
      throw new Error(
        `The saved record for task ${taskId} is neither an engine nor an Explore execution`
      );
    if (
      kind === "explore" &&
      (state.runId !== taskId ||
        (state.terminationReason !== null &&
          typeof state.terminationReason !== "string"))
    )
      throw new Error(
        `The saved Explore record for task ${taskId} has an unrecognized run identity or termination`
      );
    const { runId } = executionRun(state, taskId);
    if (runId !== (expectedRunId ?? null))
      throw new Error(
        runId
          ? `The saved record's execution identity is ${runId}; supply it as --expected-run-id`
          : "The saved record carries no execution identity to match --expected-run-id"
      );
    if (operatorAbandonment(state))
      throw new Error(`Task ${taskId} was already abandoned by the operator`);

    const at = now().toISOString();
    const prior =
      kind === "engine"
        ? {
            outcome: state.status,
            phase: state.currentPhase ?? null,
            failedPhase: state.failedPhase ?? null,
            finishedAt: state.finishedAt ?? null,
            error: state.error ?? null,
          }
        : {
            outcome: state.terminationReason,
            investigationOutcome: state.investigationOutcome ?? null,
            phase: state.history?.at(-1)?.phase ?? null,
            publicationStatus: state.publication?.status ?? null,
            error: state.error ?? null,
            cleanupError: state.cleanupError ?? null,
            repositoryError: state.repositoryError ?? null,
          };
    const event = {
      type: "operator-abandoned",
      at,
      reason: operatorReason,
      execution: { taskId, kind, runId, contentDigest: digest },
      prior,
      attestation: {
        stoppedWorkAttested: true,
        statement: ATTESTATION,
        evidence: evidenceReference,
      },
    };
    state.events = [
      ...(Array.isArray(state.events) ? state.events : []),
      event,
    ];
    if (kind === "engine") {
      if (state.status === "running") {
        state.failedPhase = state.currentPhase;
        state.status = "failed";
        state.currentPhase = "finished";
        state.finishedAt = at;
        state.error = `Execution abandoned by the operator: ${operatorReason}`;
      }
    } else {
      if (state.terminationReason === null)
        state.terminationReason = "interrupted";
      // The operator's decision time; never when processes actually stopped, or a publication or cleanup succeeded.
      state.endedAt ??= at;
    }
    const contents = `${JSON.stringify(state, null, 2)}\n`;
    await save(statePath, contents);
    return {
      taskId,
      kind,
      runId,
      statePath,
      event,
      outcome: kind === "engine" ? state.status : state.terminationReason,
      contentDigest: contentDigest(contents),
    };
  } finally {
    await releaseLease(lock, owner);
  }
}

function parseAbandonArguments(args) {
  const options = {};
  const names = {
    "--task-id": "taskId",
    "--reason": "reason",
    "--evidence": "evidence",
    "--expected-digest": "expectedDigest",
    "--expected-run-id": "expectedRunId",
    "--state-dir": "stateDirectory",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--attest-stopped" && options.attestStopped === undefined)
      options.attestStopped = true;
    else if (
      names[arg] &&
      options[names[arg]] === undefined &&
      args[i + 1] !== undefined &&
      !args[i + 1].startsWith("--")
    )
      options[names[arg]] = args[++i];
    else throw new Error(ABANDON_USAGE);
  }
  return options;
}

export async function runAbandonCommand(args, dependencies = {}) {
  let options;
  try {
    options = parseAbandonArguments(args);
  } catch {
    console.error(ABANDON_USAGE);
    return 2;
  }
  try {
    const result = await abandonExecution({ ...options, ...dependencies });
    console.log(
      JSON.stringify(
        {
          ...result,
          note: "Saved locally only. No label, report, model or storage was touched, and nothing here proves the processes or cleanup stopped.",
        },
        null,
        2
      )
    );
    return 0;
  } catch (error) {
    console.error(
      `Abandonment not recorded: ${error instanceof Error ? error.message : String(error)}`
    );
    return 1;
  }
}
