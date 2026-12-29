// Activity record state: what a saved record says about whether its issue needs attention and which pull request it
// published, and the canonical-directory admission refusal built on the end rules in `saved-record-end.ts` (ADR 0007).
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { TERMINAL_STATUSES, recordKind } from "../execution-run.ts";
import {
  abandonmentEvidence,
  recordResolved,
  updateBranchNeedsOwner,
  type SavedRecord,
} from "../saved-record-end.ts";
import { outcomeFacts, readRunOutcome } from "../run-outcome-read.ts";
import { isReviewTarget, savedActivityTarget } from "./activity-target.ts";
import type { SourceIssue } from "./source-association.ts";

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
  if (state?.kind === "update-branch") return updateBranchNeedsOwner(state);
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
