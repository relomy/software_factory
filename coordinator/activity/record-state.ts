// Activity record state: what a saved record says about whether its execution has ended or been resolved, and the
// canonical-directory admission refusal built on it (ADR 0007).
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  TERMINAL_STATUSES,
  UPDATE_BRANCH_NEEDS_OWNER,
  UPDATE_BRANCH_OUTCOMES,
  executionRun,
  recordKind,
  type ExecutionRecord,
} from "../execution-run.ts";
import { outcomeFacts, readRunOutcome } from "../run-outcome-read.ts";
import { isReviewTarget, savedActivityTarget } from "./activity-target.ts";
import type { SourceIssue } from "./source-association.ts";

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
interface SavedRecord extends ExecutionRecord {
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

/** The saved record as the activity label's facts reread it from disk. */
export interface FactsRecord extends SavedRecord {
  activity?: { attempt?: string } | null;
  sourceAssociation?: SourceIssue | null;
}

/** What `issueNeedsAttention` reads of an engine's state. */
interface AttentionState {
  kind?: string;
  updateBranch?: { outcome?: unknown } | null;
  publicationNeedsAttention?: unknown;
  publication?: unknown;
  status?: string;
  terminationReason?: unknown;
  activity?: { managesAttention?: unknown } | null;
  activityTarget?: unknown;
  sourceAssociation?: unknown;
}

/** The result of `abandonmentEvidence`. */
type AbandonmentEvidence =
  | { present: false; event?: undefined; problem?: undefined }
  | { present: true; event: RecordEvent; problem?: undefined }
  | { present: true; problem: string; event?: undefined };

/** The part of a saved run that says which pull request it published. */
export interface PublishedState {
  publication?: unknown;
}

/** The number of the pull request a saved run published, or undefined. */
export function publishedPullRequestNumber(state: PublishedState) {
  const number = (
    state.publication as { pullRequest?: { number?: unknown } } | null
  )?.pullRequest?.number;
  return Number.isSafeInteger(number) ? (number as number) : undefined;
}

/** The repository (`owner/name`) of the pull request a saved run published, read from its URL, or undefined. The pull
 * request is in the checkout's repository, which is not the source issue's when the task names another one. */
export function publishedPullRequestRepository(state: PublishedState) {
  const url = (state.publication as { pullRequest?: { url?: unknown } } | null)
    ?.pullRequest?.url;
  return typeof url === "string"
    ? /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url)?.[1]
    : undefined;
}

/** An Explore whose report is not on the issue: a verdict it reached is not one the owner can read. */
export function exploreReportUnpublished(
  state?: {
    publication?: unknown;
  } | null,
) {
  return (
    (state?.publication as { status?: unknown } | null | undefined)?.status !==
    "published"
  );
}

export function issueNeedsAttention(state?: AttentionState | null) {
  // An `update-branch` run needs the owner when its saved outcome says so.
  if (state?.kind === "update-branch")
    return (
      updateBranchEnded(state) &&
      UPDATE_BRANCH_NEEDS_OWNER.includes(state.updateBranch!.outcome as string)
    );
  // An accepted Explore that timed out or failed without a verdict, or whose report was never published, needs the owner.
  if (state?.kind === "explore")
    return (
      typeof state.terminationReason === "string" &&
      (state.terminationReason !== "normal" || exploreReportUnpublished(state))
    );
  const outcome = readRunOutcome(state);
  // A Review needs attention when it ends `failed`, `checks-failed` or `needs-human`.
  if (isReviewTarget(savedActivityTarget(state)))
    return (
      outcome.status === "failed" ||
      outcome.status === "checks-failed" ||
      outcome.status === "needs-human"
    );
  return (
    state?.publicationNeedsAttention === true ||
    (state?.activity?.managesAttention === true &&
      outcomeFacts(outcome).needsOperatorAction)
  );
}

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
  const events = Array.isArray(record?.events)
    ? record.events.filter((event) => event?.type === "operator-abandoned")
    : [];
  if (events.length === 0) return { present: false };
  const problem = (why: string) => ({ present: true as const, problem: why });
  if (events.length > 1) return problem("more than one abandonment is saved");
  const [event] = events as [RecordEvent, ...RecordEvent[]];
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
    record.events!.findLastIndex(
      (e) => e?.type === "activity-attempt-started",
    ) > record.events!.indexOf(event)
  )
    return problem("it predates the latest attempt");
  const ended =
    kind === "engine"
      ? TERMINAL_STATUSES.has(record.status as string)
      : typeof record.terminationReason === "string" &&
        (validTime(record.finalEndedAt) || validTime(record.endedAt));
  if (!ended) return problem("the record does not carry a recorded end");
  return { present: true, event };
}

/**
 * Whether a saved record is an ended `update-branch` run: one saved by `update-branch.ts` with a known outcome. It
 * saves its record once, at its end, with no engine `status`, so the outcome is what says it ended. A record with a
 * missing or unknown outcome is not one, and stays refused.
 */
export const updateBranchEnded = (record?: {
  kind?: string;
  updateBranch?: { outcome?: unknown } | null;
}) =>
  record?.kind === "update-branch" &&
  (UPDATE_BRANCH_OUTCOMES as readonly unknown[]).includes(
    record.updateBranch?.outcome,
  );

/**
 * Whether a saved record has a recorded end: an engine record's terminal status, or an Explore record's final-end
 * evidence. An operator abandonment is separate (see `recordResolved`).
 */
export const recordEnded = (record: SavedRecord) =>
  recordKind(record) === "explore"
    ? exploreFinalEnded(record)
    : TERMINAL_STATUSES.has(record.status as string) ||
      updateBranchEnded(record);

/**
 * Whether a saved record is resolved for admission: it has a recorded end, or (for Explore) trustworthy
 * operator-abandonment evidence. An engine abandonment is saved as a terminal status, so it already counts as ended.
 */
export const recordResolved = (record: SavedRecord) =>
  recordKind(record) === "explore"
    ? exploreResolved(record)
    : TERMINAL_STATUSES.has(record.status as string) ||
      updateBranchEnded(record);

/**
 * Whether an Explore record is resolved for admission: it carries final-end evidence, or an operator
 * explicitly abandoned it (trustworthy abandonment evidence). Neither proves cleanup beyond what each states.
 */
export function exploreResolved(record: SavedRecord) {
  if (exploreFinalEnded(record)) return true;
  const abandonment = abandonmentEvidence(record);
  return abandonment.present && !abandonment.problem;
}

// Legacy readiness side files may carry a parent's identity or damaged contents. Execution-shaped records with a
// borrowed identity remain ambiguous and are refused.
const LEGACY_SIDE_FILE = /^(publication|answer)-/;

function isLegacySideFile(name: string, record: SavedRecord) {
  if (!LEGACY_SIDE_FILE.test(name)) return false;
  return !(
    Array.isArray(record.history) ||
    record.kind === "explore" ||
    record.status === "running" ||
    TERMINAL_STATUSES.has(record.status as string)
  );
}

/** The lower-cased repository a saved record belongs to, or `undefined` when it names none readably. */
function savedRecordRepository(record: SavedRecord & { repo?: unknown }) {
  const repo =
    recordKind(record) === "explore" && typeof record.repo === "string"
      ? record.repo
      : savedActivityTarget(record)?.repo;
  return typeof repo === "string" && repo !== ""
    ? repo.toLowerCase()
    : undefined;
}

/**
 * Refuses managed admission while the canonical directory holds unresolved or ambiguous execution of the run's own
 * repository. Run under the existing lease. It reads only the recognized top-level records of this one directory (never a scan of other
 * directories), and skips the selected task's own record, which has its own supported-recovery guards. A lock that
 * is absent, a saved terminal outcome or a manually cleared stale lock is not proof that descendants stopped, so
 * only a saved terminal engine outcome (an operator-abandoned running engine record is saved as one), a
 * final-ended Explore record or an explicitly abandoned Explore record counts as resolved.
 */
export async function assertCanonicalAdmission({
  stateDirectory,
  selectedTaskId,
  repo,
}: {
  stateDirectory: string;
  selectedTaskId: string;
  repo: string;
}) {
  const runRepo = repo.toLowerCase();
  const refuse: (name: string, why: string) => never = (name, why) => {
    throw new Error(
      `Managed activity refused: ${name} ${why}. Resolve it first (inspect and stop its work, then use a supported resume or explicit abandonment); a missing lock or manually cleared lease does not resolve it`,
    );
  };
  for (const name of (await readdir(stateDirectory)).sort()) {
    if (!name.endsWith(".json") || name === `${selectedTaskId}.json`) continue;
    let record: SavedRecord;
    try {
      record = JSON.parse(
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        await readFile(join(stateDirectory, name), "utf8"),
      ) as SavedRecord;
    } catch {
      if (LEGACY_SIDE_FILE.test(name)) continue;
      refuse(name, "is corrupt or unreadable");
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      if (LEGACY_SIDE_FILE.test(name)) continue;
      refuse(name, "is not a recognizable record");
    }
    if (typeof record.taskId !== "string") continue;
    if (record.taskId !== basename(name, ".json")) {
      if (isLegacySideFile(name, record)) continue;
      refuse(name, "has an identity that does not match its filename");
    }
    if (recordResolved(record)) continue;
    // An unresolved record of another repository is that repository's to resolve; one with no readable repository
    // blocks every repository.
    const recordRepo = savedRecordRepository(record);
    if (recordRepo !== undefined && recordRepo !== runRepo) continue;
    const abandonment = abandonmentEvidence(record);
    if (recordKind(record) === "explore") {
      refuse(
        name,
        abandonment.problem
          ? `is an Explore record whose abandonment evidence cannot be trusted (${abandonment.problem})`
          : "is an Explore record without trustworthy final-end evidence",
      );
    }
    if (abandonment.present)
      refuse(
        name,
        `is not ended and its abandonment evidence cannot be trusted (${abandonment.problem ?? "it is not ended"})`,
      );
    refuse(
      name,
      record.status === "running"
        ? `is an unresolved running execution${record.sourceAssociation ? "" : " (legacy, no source association)"}`
        : "has an unrecognized status",
    );
  }
}
