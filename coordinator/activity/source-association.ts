// Source association: the explicit `{ repo, issue }` an operator or task author supplies, and the one saved with a run.
// Nothing here infers a source; it only validates, compares and describes what was supplied or saved.
import { readFile } from "node:fs/promises";

/** A normalized source issue: the lower-cased repository and a positive issue number. */
export interface SourceIssue {
  repo: string;
  issue: number;
}

/** An unvalidated source issue as an operator, task file or saved record supplies it. */
type SourceIssueCandidate =
  | { repo?: unknown; issue?: unknown }
  | null
  | undefined;

/** The part of a saved run record that carries its association. */
interface SavedRecord {
  taskId?: unknown;
  sourceAssociation?: SourceIssueCandidate;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Normalizes one explicit source issue to `{ repo, issue }` (repository lower-cased, issue a positive integer) or
 * throws. Nothing here infers a source: it validates only what an operator or task author supplied.
 */
export function normalizeSourceIssue(
  value: SourceIssueCandidate,
  label = "source issue",
): SourceIssue {
  const valid =
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.repo === "string" &&
    REPOSITORY.test(value.repo) &&
    Number.isSafeInteger(value.issue) &&
    (value.issue as number) > 0;
  if (!valid)
    throw new Error(
      `Invalid ${label}: expected { "repo": "owner/name", "issue": <positive integer> }`,
    );
  return {
    repo: (value.repo as string).toLowerCase(),
    issue: value.issue as number,
  };
}

/**
 * The explicit association a manual task file carries in `input.sourceIssue`, or undefined.
 */
export function taskSourceIssue(
  task: { input?: { sourceIssue?: SourceIssueCandidate } } | null | undefined,
): SourceIssue | undefined {
  const value = task?.input?.sourceIssue;
  if (value === undefined || value === null) return undefined;
  return normalizeSourceIssue(value, "input.sourceIssue");
}

/**
 * Parses `--source-issue`: `<number>` in the default repository (a name, or a function that resolves it only when
 * the bare form needs it), or `<owner>/<name>#<number>`.
 */
export function parseSourceIssueFlag(
  text: string,
  defaultRepo: string | (() => string | undefined) | undefined,
): SourceIssue {
  const full = /^([^#\s]+)#(\d+)$/.exec(text);
  const bare = /^(\d+)$/.exec(text);
  if (!full && !bare)
    throw new Error(
      "--source-issue requires <number> or <owner>/<name>#<number>",
    );
  const repo = full
    ? full[1]
    : typeof defaultRepo === "function"
      ? defaultRepo()
      : defaultRepo;
  if (!repo)
    throw new Error(
      "--source-issue <number> needs --repo to name its repository; otherwise use <owner>/<name>#<number>",
    );
  return normalizeSourceIssue(
    { repo, issue: Number(full ? full[2] : bare![1]) },
    "--source-issue",
  );
}

/** Whether a saved association is exactly a normalized-valid `{ repo, issue }` (no other keys). */
export function isSourceAssociation(value: unknown): value is SourceIssue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).sort().join() !== "issue,repo") return false;
  try {
    normalizeSourceIssue(value);
    return true;
  } catch {
    return false;
  }
}

export const describeSourceIssue = (source: SourceIssue) =>
  `${source.repo}#${source.issue}`;

/** Whether two normalized associations name the same repository and issue. */
export function sameSourceIssue(left: SourceIssue, right: SourceIssue) {
  return (
    left.repo.toLowerCase() === right.repo.toLowerCase() &&
    left.issue === right.issue
  );
}

/**
 * Refuses a supplied association that differs from the one saved with a run. Pure and run before any retained work
 * is reopened or changed: a changed association is never silently retargeted, whatever the report configuration. A
 * legacy record with no saved association takes the supplied one (or none); nothing is ever inferred.
 */
export function assertSourceAssociation({
  saved,
  supplied,
  taskId,
  retained,
}: {
  saved?: SourceIssue | null;
  supplied?: SourceIssue | null;
  taskId: string;
  retained?: string;
}) {
  if (!saved || !supplied || sameSourceIssue(saved, supplied)) return;
  throw new Error(
    `Task ${taskId} is saved with source issue ${describeSourceIssue(saved)} but ${describeSourceIssue(supplied)} was supplied; a resume never retargets saved work${retained ? `; the ${retained}` : ""}`,
  );
}

// The association saved with this run's own record, or undefined for a new or legacy record. The caller holds the lease.
export async function savedSourceAssociation(
  statePath: string,
  taskId: string,
) {
  let saved: SavedRecord | undefined;
  try {
    saved = JSON.parse(await readFile(statePath, "utf8")) as SavedRecord;
  } catch {
    return undefined;
  }
  if (saved?.taskId !== taskId || !saved.sourceAssociation) return undefined;
  return normalizeSourceIssue(saved.sourceAssociation, "saved source issue");
}
