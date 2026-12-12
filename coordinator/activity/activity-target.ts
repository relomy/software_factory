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

export const issueTarget = (source: SourceIssue): ActivityTarget => ({
  repo: source.repo,
  number: source.issue,
  kind: "issue",
});

export const pullRequestTarget = (
  repo: string,
  number: number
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
 * source association; one with neither has none.
 */
export function savedActivityTarget(
  record: TargetRecord | null | undefined
): ActivityTarget | undefined {
  if (isTarget(record?.activityTarget)) return { ...record.activityTarget };
  return isSourceAssociation(record?.sourceAssociation)
    ? issueTarget(record.sourceAssociation)
    : undefined;
}

export const describeActivityTarget = (target: ActivityTarget) =>
  `${target.kind === "issue" ? "issue" : "pull request"} ${target.repo}#${target.number}`;

export const sameActivityTarget = (
  left: ActivityTarget,
  right: ActivityTarget
) =>
  left.repo.toLowerCase() === right.repo.toLowerCase() &&
  left.number === right.number &&
  left.kind === right.kind;

/** Refuses a supplied target that differs from the saved one, as a changed source is refused: before anything reopens. */
export function assertActivityTarget({
  saved,
  supplied,
  taskId,
  retained,
}: {
  saved?: ActivityTarget | null;
  supplied?: ActivityTarget | null;
  taskId: string;
  retained?: string;
}) {
  if (!saved || !supplied || sameActivityTarget(saved, supplied)) return;
  throw new Error(
    `Task ${taskId} is saved with activity target ${describeActivityTarget(saved)} but ${describeActivityTarget(supplied)} was supplied; a resume never retargets saved work${retained ? `; the ${retained}` : ""}`
  );
}
