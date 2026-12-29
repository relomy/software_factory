// Saved-record end: what a saved run record says about whether its execution has stopped, ended, been resolved or
// needs the owner, for each record kind (an engine record, an Explore record, an `update-branch` record). These are
// separate questions with separate answers (ADR 0007, GLOSSARY "Run outcome"):
//
// - stopped (`recordTerminated`): the record carries a termination, whatever evidence backs it;
// - ended (`recordEnded`): the record carries evidence that its lifecycle ended (an engine's terminal status, an
//   Explore's final-end evidence, an `update-branch` run's known outcome);
// - resolved (`recordResolved`): ended, or an Explore trustworthily abandoned by the operator, which admission accepts;
// - needs the owner (`updateBranchNeedsOwner`): an ended `update-branch` run whose outcome asks for the owner.
//
// Prune's "finished clean" rule for Explore (`prune-records.ts`) is a fifth, stricter question and stays there.
import {
  TERMINAL_STATUSES,
  UPDATE_BRANCH_NEEDS_OWNER,
  UPDATE_BRANCH_OUTCOMES,
  executionRun,
  recordKind,
  type ExecutionRecord,
} from "./execution-run.ts";

/** An operator abandonment event, as far as `abandonmentEvidence` reads it. */
interface RecordEvent {
  type?: string;
  at?: unknown;
  reason?: unknown;
  execution?: {
    taskId?: unknown;
    kind?: unknown;
    runId?: unknown;
  } | null;
  attestation?: { stoppedWorkAttested?: unknown; evidence?: unknown };
}

/** The fields of a saved record that these checks read. */
export interface SavedRecord extends ExecutionRecord {
  taskId?: string;
  status?: string;
  events?: RecordEvent[];
  terminationReason?: unknown;
  finalEndedAt?: unknown;
  endedAt?: unknown;
  activity?: unknown;
  activityHistory?: unknown;
  error?: unknown;
  history?: unknown;
  sourceAssociation?: unknown;
}

/** The result of `abandonmentEvidence`. */
type AbandonmentEvidence =
  | { present: false; event?: undefined; problem?: undefined }
  | { present: true; event: RecordEvent; problem?: undefined }
  | { present: true; problem: string; event?: undefined };

export const isTerminalStatus = (status: unknown) =>
  typeof status === "string" && TERMINAL_STATUSES.has(status);

// Explore's end is evidenced by `finalEndedAt`, saved atomically only after runner close and retained-head capture.
// A saved termination alone is not that evidence: `normal` and `deadline` were saved at an early checkpoint, and the
// timestamp is an end fact (when the lifecycle ended), never proof of when processes stopped.
//
// Legacy records (saved before activity existed, so with no activity facts) have no timestamp. They are accepted only
// where their own content proves the one save that follows cleanup wrote them. Before `finalEndedAt`, Explore saved
// its state at checkpoints that carried only `normal` (after the investigation) or `deadline` (before cleanup), and
// again once after runner close; every other termination value, and the top-level error text, were set only in memory
// until that last save. An operator abandonment is never cleanup evidence, whatever termination it wrote.
const EARLY_CHECKPOINT_TERMINATIONS = new Set(["normal", "deadline"]);

export function exploreFinalEnded(record: SavedRecord) {
  if (record.terminationReason == null) return false;
  if (typeof record.finalEndedAt === "string")
    return Number.isFinite(Date.parse(record.finalEndedAt));
  if (record.activity !== undefined || record.activityHistory !== undefined)
    return false;
  if (
    Array.isArray(record.events) &&
    record.events.some((event) => event?.type === "operator-abandoned")
  )
    return false;
  if (record.endedAt !== undefined) return false;
  if (typeof record.terminationReason !== "string") return false;
  if (!EARLY_CHECKPOINT_TERMINATIONS.has(record.terminationReason)) return true;
  return (
    record.terminationReason === "normal" && typeof record.error === "string"
  );
}

/** Whether an Explore record carries any termination, with or without final-end evidence. */
export const exploreTerminated = (record: { terminationReason?: unknown }) =>
  record.terminationReason !== null && record.terminationReason !== undefined;

const validTime = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const nonempty = (value: unknown) =>
  typeof value === "string" && value.trim() !== "";

/**
 * The durably saved operator abandonment of one saved record, validated for what it claims: exactly one
 * `operator-abandoned` event, saved after the latest attempt began, whose execution identity (task, kind, run) matches this record, with a reason, a
 * readable decision time and the stopped-work attestation with any supplied evidence reference, over a recorded end (a
 * terminal engine outcome, or an Explore termination with an end time). Pure. Returns `{ present: false }` when the
 * record carries none, `{ present: true, event }` when it is trustworthy, and `{ present: true, problem }` when it
 * is present but ambiguous or corrupt, which is never read as an abandonment and never guessed around.
 *
 * It is the operator's decision, not cleanup evidence: it says nothing about when processes stopped or whether
 * cleanup or publication succeeded.
 */
export function abandonmentEvidence(record: SavedRecord): AbandonmentEvidence {
  const all = Array.isArray(record?.events) ? record.events : [];
  const events = all.filter((event) => event?.type === "operator-abandoned");
  const [event] = events;
  if (event === undefined) return { present: false };
  const problem = (why: string) => ({ present: true as const, problem: why });
  if (events.length > 1) return problem("more than one abandonment is saved");
  const kind = recordKind(record);
  const execution = event.execution;
  if (!execution || typeof execution !== "object")
    return problem("it names no execution");
  if (execution.taskId !== record.taskId || execution.kind !== kind)
    return problem("it names a different execution");
  const { runId } = executionRun(record, record.taskId);
  if ((execution.runId ?? null) !== runId)
    return problem("it names a different run");
  if (!validTime(event.at)) return problem("its decision time is unreadable");
  if (!nonempty(event.reason)) return problem("it records no reason");
  if (event.attestation?.stoppedWorkAttested !== true)
    return problem("it lacks the stopped-work attestation");
  if (
    event.attestation.evidence !== undefined &&
    !nonempty(event.attestation.evidence)
  )
    return problem("its supplied evidence reference is invalid");
  // A later attempt supersedes it: the decision is about the execution as it was, never a later one.
  if (
    all.findLastIndex((e) => e?.type === "activity-attempt-started") >
    all.indexOf(event)
  )
    return problem("it predates the latest attempt");
  const ended =
    kind === "engine"
      ? isTerminalStatus(record.status)
      : typeof record.terminationReason === "string" &&
        (validTime(record.finalEndedAt) || validTime(record.endedAt));
  if (!ended) return problem("the record does not carry a recorded end");
  return { present: true, event };
}

/** The fields of a saved record that the `update-branch` rules read. */
interface UpdateBranchRecord {
  kind?: string;
  updateBranch?: { outcome?: unknown } | null;
}

/**
 * Whether a saved record is an ended `update-branch` run: one saved by `update-branch.ts` with a known outcome. It
 * saves its record once, at its end, with no engine `status`, so the outcome is what says it ended. A record with a
 * missing or unknown outcome is not one, and stays refused.
 */
export const updateBranchEnded = (record?: UpdateBranchRecord) =>
  record?.kind === "update-branch" &&
  UPDATE_BRANCH_OUTCOMES.some(
    (outcome) => outcome === record.updateBranch?.outcome,
  );

/** Whether an ended `update-branch` run saved an outcome that needs the owner. */
export const updateBranchNeedsOwner = (record?: UpdateBranchRecord) =>
  updateBranchEnded(record) &&
  UPDATE_BRANCH_NEEDS_OWNER.some(
    (outcome) => outcome === record?.updateBranch?.outcome,
  );

/** Whether a record that is not an Explore record has ended: an engine's terminal status or an `update-branch` outcome. */
const nonExploreEnded = (record: SavedRecord) =>
  isTerminalStatus(record.status) || updateBranchEnded(record);

/**
 * Whether a saved record has a recorded end: an engine record's terminal status, an `update-branch` run's known
 * outcome, or an Explore record's final-end evidence. An operator abandonment is separate (see `recordResolved`).
 */
export const recordEnded = (record: SavedRecord) =>
  recordKind(record) === "explore"
    ? exploreFinalEnded(record)
    : nonExploreEnded(record);

/**
 * Whether a saved record has stopped: an Explore record carries a termination (with or without final-end evidence),
 * any other record has ended.
 */
export const recordTerminated = (record: SavedRecord) =>
  recordKind(record) === "explore"
    ? exploreTerminated(record)
    : nonExploreEnded(record);

/**
 * Whether a saved record is resolved for admission: it has a recorded end, or (for Explore) trustworthy
 * operator-abandonment evidence. An engine abandonment is saved as a terminal status, so it already counts as ended.
 */
export const recordResolved = (record: SavedRecord) =>
  recordKind(record) === "explore"
    ? exploreResolved(record)
    : nonExploreEnded(record);

/**
 * Whether an Explore record is resolved for admission: it carries final-end evidence, or an operator
 * explicitly abandoned it (trustworthy abandonment evidence). Neither proves cleanup beyond what each states.
 */
export function exploreResolved(record: SavedRecord) {
  if (exploreFinalEnded(record)) return true;
  const abandonment = abandonmentEvidence(record);
  return abandonment.present && !abandonment.problem;
}
