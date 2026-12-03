// Repair eligibility: freshly reload the canonical records and decide whether a selected execution is a safely
// ended, associated engine or Explore execution that label repair may act on, or refuse (ADR 0007).
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  abandonmentEvidence,
  assertCanonicalAdmission,
  exploreFinalEnded,
  exploreResolved,
  isSourceAssociation,
  issueNeedsAttention,
  recordEnded,
  sameSourceIssue,
} from "../activity.ts";
import { publicationNeedsOperator } from "../recovery-classification.ts";
import {
  executionRun,
  recordKind,
  type ExecutionRecord,
} from "../execution-run.ts";

/** An explicit source issue, as the activity checks read it. */
type SourceIssue = Parameters<typeof sameSourceIssue>[0];

/** One line of an execution's coordinator lifecycle diagnostics. */
interface LifecycleEntry {
  taskId?: unknown;
  runId?: unknown;
  event?: unknown;
}

/** The activity facts of a saved record that eligibility reads. */
interface RepairActivity {
  attempt?: unknown;
  policy?: unknown;
  skipReason?: unknown;
  sync?: { attempt?: unknown } | null;
  attentionSync?: { attempt?: unknown } | null;
  managesAttention?: unknown;
  acceptedAt: string;
}

/** A saved record as eligibility reads it. The hand checks below decide what it really holds. */
interface RepairRecord {
  taskId?: string;
  kind?: string;
  status?: string;
  events?: { type?: string; attempt?: unknown }[];
  sourceAssociation?: SourceIssue | null;
  activity?: RepairActivity | null;
  publicationNeedsAttention?: boolean;
}

export class RepairRefused extends Error {}

export const refuse: (message: string) => never = (message) => {
  throw new RepairRefused(`Repair refused: ${message}`);
};

// The process that saved the end is known to have finished (runner close and final synchronization) only when the
// diagnostics linked to the execution record its end. Anything else is outstanding stale-owner/cleanup uncertainty.
async function processEndRecorded(
  directory: string,
  state: ExecutionRecord,
  taskId: string
) {
  const { runId } = executionRun(state, taskId);
  if (!runId) return false;
  try {
    const text = await readFile(
      join(directory, "diagnostics", taskId, "coordinator-lifecycle.jsonl"),
      "utf8"
    );
    return text.split("\n").some((line) => {
      try {
        const entry = JSON.parse(line) as LifecycleEntry | null;
        return (
          entry?.taskId === taskId &&
          entry.runId === runId &&
          entry.event === "run-ended"
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Freshly reloads the recognized records of the canonical directory and decides whether the selected execution
 * is a known safely ended, associated engine or Explore execution with its activity enabled. Returns the facts repair may act
 * on, or throws a refusal. Reads only; the caller holds the lease.
 */
export async function loadCurrent({
  directory,
  taskId,
  acknowledgement,
}: {
  directory: string;
  taskId: string;
  acknowledgement: string | undefined;
}) {
  try {
    await assertCanonicalAdmission({
      stateDirectory: directory,
      selectedTaskId: taskId,
    });
  } catch (error) {
    refuse(
      error instanceof Error
        ? error.message.replace(/^Managed activity refused: /u, "")
        : String(error)
    );
  }
  let state: RepairRecord;
  try {
    state = JSON.parse(
      await readFile(join(directory, `${taskId}.json`), "utf8")
    ) as RepairRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
      refuse(`No saved state record exists for task ${taskId}`);
    refuse(`The saved record for task ${taskId} is corrupt or unreadable`);
  }
  if (!state || typeof state !== "object" || Array.isArray(state))
    refuse(`The saved record for task ${taskId} is not a recognizable record`);
  if (state.taskId !== taskId)
    refuse(`The saved record's identity does not match task ${taskId}`);
  if (state.kind !== undefined && state.kind !== "explore")
    refuse(`Task ${taskId} is a record of an unsupported kind`);
  // An operator abandonment counts only when its saved evidence is trustworthy for this execution; present but
  // ambiguous or corrupt evidence is refused, never guessed around.
  const abandonment = abandonmentEvidence(state);
  if (abandonment.problem)
    refuse(
      `Task ${taskId} has abandonment evidence that cannot be trusted (${abandonment.problem})`
    );
  const abandoned = abandonment.present;
  if (state.kind === "explore") {
    if (!exploreResolved(state))
      refuse(
        `Task ${taskId} is an Explore record without trustworthy final-end evidence`
      );
  } else if (!recordEnded(state)) {
    refuse(
      `Task ${taskId} has not ended (saved status ${JSON.stringify(state.status)}); resolve it first with a supported resume or explicit abandonment`
    );
  }
  if (!state.sourceAssociation)
    refuse(
      `Task ${taskId} has no source association (an unassociated legacy record)`
    );
  if (!isSourceAssociation(state.sourceAssociation))
    refuse(`Task ${taskId} has an invalid source association`);
  const activity = state.activity;
  if (!activity || typeof activity.attempt !== "string" || !activity.attempt)
    refuse(`Task ${taskId} has an associated record with no activity attempt`);
  if (activity.policy !== "enabled")
    refuse(
      `Task ${taskId} did not report activity (skipped: ${activity.skipReason ?? "unknown"})`
    );
  const started = (Array.isArray(state.events) ? state.events : []).filter(
    (event) => event?.type === "activity-attempt-started"
  );
  if (
    started.at(-1)?.attempt !== activity.attempt ||
    (activity.sync && activity.sync.attempt !== activity.attempt) ||
    (activity.attentionSync &&
      activity.attentionSync.attempt !== activity.attempt)
  )
    refuse(
      `Task ${taskId} has activity facts that do not correlate with its current attempt`
    );
  // Explore saves its end fact only after cleanup, so the saved final-end evidence is enough; an engine's terminal
  // save precedes cleanup, so it needs the correlated process end, the operator's attested abandonment (which says
  // the work was inspected and stopped, and is saved in the repair event) or an explicit acknowledgement.
  const ended =
    recordKind(state) === "explore"
      ? exploreFinalEnded(state)
      : await processEndRecorded(directory, state, taskId);
  const viaAbandonment = !ended && abandoned;
  if (!ended && !viaAbandonment && !acknowledgement)
    refuse(
      `Task ${taskId} ended, but there is no correlated record that the process ended and finished cleanup; inspect and stop any remaining work, then repeat with --acknowledge-uncertainty "<what you inspected>"`
    );
  const attention: "present" | "absent" | undefined =
    issueNeedsAttention(state) || publicationNeedsOperator(state)
      ? "present"
      : activity.managesAttention
        ? "absent"
        : undefined;
  if (attention) {
    const names = (await readdir(directory)).filter(
      (name) => name.endsWith(".json") && name !== `${taskId}.json`
    );
    const others = await Promise.all(
      names.map(async (name) => {
        try {
          return JSON.parse(
            await readFile(join(directory, name), "utf8")
          ) as RepairRecord | null;
        } catch {
          // Admission already handles unreadable execution records.
          return null;
        }
      })
    );
    if (
      others.some(
        (other) =>
          other?.activity?.policy === "enabled" &&
          isSourceAssociation(other.sourceAssociation) &&
          sameSourceIssue(other.sourceAssociation, state.sourceAssociation!) &&
          other.activity.acceptedAt >= activity.acceptedAt
      )
    )
      refuse("A newer activity attempt owns the source issue");
  }
  return {
    source: { ...state.sourceAssociation },
    attempt: activity.attempt,
    acknowledged: !ended && !viaAbandonment,
    basis: viaAbandonment ? "operator-abandonment" : undefined,
    attention,
  };
}
