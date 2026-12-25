// Activity target: the item a run's activity labels are written to (repository, number, kind), separate from the source
// association that supplies a Review its context. Implement and Explore target their source issue; a Review targets the
// pull request it reviews.
import { isSourceAssociation, type SourceIssue } from "./source-association.ts";

/** The labelled item: an issue or a pull request, in a lower-cased repository. */
export interface ActivityTarget {
  repo: string;
  number: number;
  kind: "issue" | "pull-request";
}

/** The part of a saved record that names its target. */
interface TargetRecord {
  activityTarget?: unknown;
  sourceAssociation?: unknown;
}

const issueTarget = (source: SourceIssue): ActivityTarget => ({
  repo: source.repo,
  number: source.issue,
  kind: "issue",
});

export const pullRequestTarget = (
  repo: string,
  number: number,
): ActivityTarget => ({
  repo: repo.toLowerCase(),
  number,
  kind: "pull-request",
});

const isTarget = (value: unknown): value is ActivityTarget => {
  if (!value || typeof value !== "object") return false;
  const { repo, number, kind } = value as Record<string, unknown>;
  return (
    typeof repo === "string" &&
    Number.isSafeInteger(number) &&
    (number as number) > 0 &&
    (kind === "issue" || kind === "pull-request")
  );
};

/**
 * The target a saved record carries. A record saved before targets existed reads as an issue target equal to its
 * source association; one with neither has none. A saved `null` says a Review had none.
 */
export function savedActivityTarget(
  record: TargetRecord | null | undefined,
): ActivityTarget | undefined {
  if (record?.activityTarget === null) return undefined;
  if (isTarget(record?.activityTarget)) return { ...record.activityTarget };
  return isSourceAssociation(record?.sourceAssociation)
    ? issueTarget(record.sourceAssociation)
    : undefined;
}

/** Only a Review labels a pull request, so a pull request target marks a Review's run. */
export const isReviewTarget = (target: ActivityTarget | undefined) =>
  target?.kind === "pull-request";

/**
 * The one place the target fallback lives. `requested` is the item the caller asked for: the target supplied, else
 * (for a run that is not a Review) the supplied source issue. `target` is the item the labels go to: the target
 * supplied, else the one saved with the run, else the source issue (the supplied one, else the saved one). A Review
 * labels only the pull request supplied for it: its source issue is never the fallback.
 */
export function resolveActivityTarget({
  review,
  supplied,
  saved,
  source,
  savedSource,
}: {
  review?: boolean;
  supplied?: ActivityTarget;
  saved?: ActivityTarget;
  source?: SourceIssue | null;
  savedSource?: SourceIssue | null;
}): { requested?: ActivityTarget; target?: ActivityTarget } {
  const ofIssue = (issue: SourceIssue | null | undefined) =>
    issue ? issueTarget(issue) : undefined;
  const requested = supplied ?? (review ? undefined : ofIssue(source));
  if (supplied || review) return { requested, target: supplied };
  return { requested, target: saved ?? ofIssue(source ?? savedSource) };
}

export const describeActivityTarget = (target: ActivityTarget) =>
  `${target.kind === "issue" ? "issue" : "pull request"} ${target.repo}#${target.number}`;

export const sameActivityTarget = (
  left: ActivityTarget,
  right: ActivityTarget,
) =>
  left.repo.toLowerCase() === right.repo.toLowerCase() &&
  left.number === right.number &&
  left.kind === right.kind;

/** Refuses a supplied target that differs from the record's, as a changed source is refused: before anything reopens. */
export function assertSavedActivityTarget(
  record: TargetRecord | Record<string, unknown>,
  supplied: ActivityTarget | undefined,
  taskId: string,
  retained?: string,
) {
  const saved = savedActivityTarget(record);
  if (!saved || !supplied || sameActivityTarget(saved, supplied)) return;
  throw new Error(
    `Task ${taskId} is saved with activity target ${describeActivityTarget(saved)} but ${describeActivityTarget(supplied)} was supplied; a resume never retargets saved work${retained ? `; the ${retained}` : ""}`,
  );
}
