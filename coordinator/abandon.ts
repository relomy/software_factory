import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defaultStateDirectory } from "./engine.ts";
import { isOperatorAbandonment } from "./recovery-classification.ts";
import { acquireLease, releaseLease, WAIT_FOR_PRUNE } from "./lease.ts";
import {
  OPERATOR_TEXT_LIMIT,
  TASK_ID,
  executionRun,
  ambiguousExecutionRun,
  recordKind,
  type ExecutionRecord,
} from "./execution-run.ts";
import { saveRecordAtomically } from "./save-record.ts";
import { errorMessageText } from "./error-output.ts";
import { isMissing } from "./missing-file.ts";
import { isRecord } from "./json-record.ts";

const SHA256 = /^[a-f0-9]{64}$/u;
const ATTESTATION =
  "The operator attests that the selected coordinator and its descendant and sandbox work have stopped.";
export const REASON_PLACEHOLDER = "<why this execution is stranded>";

export const ABANDON_USAGE =
  "Usage: node coordinator/cli.ts abandon --task-id <id> --reason <text> [--evidence <reference>] --attest-stopped --expected-digest <sha256 from status> [--expected-run-id <id from status; required when status shows one>] [--state-dir <path>]";

export function contentDigest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function requireText(value: unknown, name: string) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > OPERATOR_TEXT_LIMIT
  )
    throw new Error(
      `Abandonment requires a nonempty ${name} of at most ${OPERATOR_TEXT_LIMIT} characters`,
    );
  return value.trim();
}

/** The fields of a saved record that abandonment reads or writes. The fields it checks itself below stay `unknown` until checked. Writers: `persist` in run-persistence.ts (the engine's `PersistedState`) and explore.ts (an Explore run's record), both through save-record.ts; this module adds the operator event. */
interface AbandonableState extends ExecutionRecord {
  taskId?: unknown;
  status?: unknown;
  terminationReason?: unknown;
  currentPhase?: unknown;
  failedPhase?: unknown;
  finishedAt?: unknown;
  endedAt?: unknown;
  error?: unknown;
  investigationOutcome?: unknown;
  cleanupError?: unknown;
  repositoryError?: unknown;
  history?: ({ phase?: unknown } | null)[];
  publication?: { status?: unknown } | null;
  events?: unknown[];
}

/** Whether a parsed saved record is an object whose lists are arrays and whose nested records are objects where present. */
const isAbandonableState = (value: unknown): value is AbandonableState =>
  isRecord(value) &&
  (value.events === undefined || Array.isArray(value.events)) &&
  (value.history === undefined || Array.isArray(value.history)) &&
  (value.publication === undefined ||
    value.publication === null ||
    isRecord(value.publication));

// The parsed record as abandonment reads it; a record that is not an object, or whose lists or nested records have the wrong type, is refused.
function abandonableState(parsed: unknown, taskId: string): AbandonableState {
  if (!isRecord(parsed))
    throw new Error(`The saved record for task ${taskId} is not an object`);
  if (!isAbandonableState(parsed))
    throw new Error(
      `The saved record for task ${taskId} has an event list, history or publication of the wrong type`,
    );
  return parsed;
}

export interface AbandonInput {
  stateDirectory?: string;
  taskId?: unknown;
  reason?: unknown;
  evidence?: unknown;
  attestStopped?: unknown;
  expectedDigest?: unknown;
  expectedRunId?: unknown;
  now?: () => Date;
  save?: (path: string, contents: string) => Promise<void>;
}

/**
 * Locally retires one retained execution without touching GitHub, models, reporters, publication or storage.
 * The selected record's outcome is kept; a running engine record becomes the existing `failed`, and an
 * Explore record with no termination becomes the existing `interrupted`. The operator decision is one
 * appended `operator-abandoned` event saved together with the end facts in a single atomic write.
 * Any existing lease refuses the command: it never takes one over.
 * The operator's fields are each checked below, so every one is optional and `unknown` until it is.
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
}: AbandonInput) {
  if (typeof taskId !== "string" || !TASK_ID.test(taskId))
    throw new Error("Abandonment requires a valid --task-id");
  const operatorReason = requireText(reason, "reason");
  if (operatorReason === REASON_PLACEHOLDER)
    throw new Error("Replace the reason placeholder");
  if (evidence !== undefined) requireText(evidence, "evidence reference");
  const evidenceReference = evidence;
  if (attestStopped !== true)
    throw new Error(
      "Abandonment requires the explicit attestation that the selected coordinator and its descendant and sandbox work stopped",
    );
  if (typeof expectedDigest !== "string" || !SHA256.test(expectedDigest))
    throw new Error(
      "Abandonment requires the expected content digest of the selected saved record (shown by status)",
    );
  const directory = resolve(stateDirectory);
  // The command's own owner name: the lease it holds is never the selected execution's old lease.
  const owner = `abandon-${taskId}`;
  let lock;
  try {
    // No signal handlers are installed here, so a signal ends the wait by ending the process.
    lock = await acquireLease(directory, owner, undefined, {
      ...WAIT_FOR_PRUNE,
      signal: undefined,
    });
  } catch (error) {
    if (isMissing(error))
      throw new Error(`State directory ${directory} does not exist`, {
        cause: error,
      });
    throw error;
  }
  try {
    const statePath = join(directory, `${taskId}.json`);
    let raw;
    try {
      raw = await readFile(statePath, "utf8");
    } catch (error) {
      if (isMissing(error))
        throw new Error(`No saved state record exists for task ${taskId}`, {
          cause: error,
        });
      throw error;
    }
    const digest = contentDigest(raw);
    if (digest !== expectedDigest)
      throw new Error(
        `The saved record for task ${taskId} changed since it was inspected (digest ${digest}); inspect it again`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`The saved record for task ${taskId} cannot be parsed`);
    }
    const state = abandonableState(parsed, taskId);
    if (state.taskId !== taskId)
      throw new Error(
        `The saved record's task identity does not match task ${taskId}`,
      );
    const kind = recordKind(state);
    if (
      kind === "engine" &&
      ((state.kind !== undefined && state.kind !== "update-branch") ||
        typeof state.status !== "string")
    )
      throw new Error(
        `The saved record for task ${taskId} is neither an engine nor an Explore execution`,
      );
    if (
      kind === "explore" &&
      (state.runId !== taskId ||
        (state.terminationReason !== null &&
          typeof state.terminationReason !== "string"))
    )
      throw new Error(
        `The saved Explore record for task ${taskId} has an unrecognized run identity or termination`,
      );
    if (ambiguousExecutionRun(state, taskId))
      throw new Error("The saved record's execution identity is ambiguous");
    const { runId } = executionRun(state, taskId);
    if (runId !== (expectedRunId ?? null))
      throw new Error(
        runId
          ? `The saved record's execution identity is ${runId}; supply it as --expected-run-id`
          : "The saved record carries no execution identity to match --expected-run-id",
      );
    if (state.events?.some(isOperatorAbandonment))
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
        ...(evidenceReference === undefined
          ? {}
          : { evidence: evidenceReference }),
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

function parseAbandonArguments(args: string[]) {
  const options: Record<string, unknown> = {};
  const names: Record<string, string> = {
    "--task-id": "taskId",
    "--reason": "reason",
    "--evidence": "evidence",
    "--expected-digest": "expectedDigest",
    "--expected-run-id": "expectedRunId",
    "--state-dir": "stateDirectory",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--attest-stopped" && options.attestStopped === undefined)
      options.attestStopped = true;
    else if (
      names[arg] &&
      options[names[arg]] === undefined &&
      args[i + 1] !== undefined &&
      !args[i + 1]!.startsWith("--")
    )
      options[names[arg]] = args[++i];
    else throw new Error(ABANDON_USAGE);
  }
  return options;
}

export async function runAbandonCommand(
  args: string[],
  dependencies: AbandonInput = {},
) {
  let options: Record<string, unknown>;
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
        2,
      ),
    );
    return 0;
  } catch (error) {
    console.error(`Abandonment not recorded: ${errorMessageText(error)}`);
    return 1;
  }
}
