// The results of a pull request review (`--review-pr`, ADR 0019): the findings list the second turn gives, the fix
// outcomes the third gives, and the one `reviewed` result the runner builds from both and the first turn's prose.
// The turns after the first run in the review's own session, which was launched without a result schema, so both
// replies are read as `<factory-result>` blocks and held to the shapes below (`agent-result-reading.ts`).
import {
  FINDING_AXES,
  FINDING_SEVERITIES,
  type ReviewFinding,
} from "./review-findings.ts";

/** The names the two later turns are read under. They are not phases: the phase stays `review`. */
export const PR_REVIEW_LIST = "review-list";
export const PR_REVIEW_FIX = "review-fix";

export const isPrReviewTurn = (name: string) =>
  name === PR_REVIEW_LIST || name === PR_REVIEW_FIX;

/** What the fix turn reports for one finding. */
export const FIX_STATUSES = ["fixed", "unresolved"] as const;

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** A finding as the list turn gives it: the review's own judgement, before any fix. */
export interface ListedFinding {
  axis: ReviewFinding["axis"];
  title: string;
  path: string;
  line: number | null;
  body: string;
  severity: ReviewFinding["severity"];
  confirmed: boolean;
}

/** What the fix turn says of one confirmed finding, by its number in the list it was given (from 1). */
export interface FixOutcome {
  number: number;
  status: (typeof FIX_STATUSES)[number];
  reason?: string;
  commit?: string;
}

function listedFindingError(item: unknown, index: number) {
  const at = `review findings[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!FINDING_AXES.includes(item.axis as never))
    return `${at} axis must be one of ${FINDING_AXES.join(", ")}`;
  for (const key of ["title", "path", "body"])
    if (!isText(item[key])) return `${at} ${key} must be a non-empty string`;
  if (
    item.line !== null &&
    item.line !== undefined &&
    !(Number.isInteger(item.line) && (item.line as number) > 0)
  )
    return `${at} line must be a positive integer or null`;
  if (!FINDING_SEVERITIES.includes(item.severity as never))
    return `${at} severity must be one of ${FINDING_SEVERITIES.join(", ")}`;
  if (typeof item.confirmed !== "boolean")
    return `${at} confirmed must be true or false`;
  return undefined;
}

function fixOutcomeError(item: unknown, index: number) {
  const at = `fix outcomes[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!Number.isInteger(item.number) || (item.number as number) < 1)
    return `${at} number must be a positive integer`;
  if (!FIX_STATUSES.includes(item.status as never))
    return `${at} status must be one of ${FIX_STATUSES.join(", ")}`;
  if (item.status === "unresolved" && !isText(item.reason))
    return `${at} is unresolved and needs a non-empty reason`;
  return undefined;
}

/** The error text for a list or fix reply, or undefined when it fits. `phase` is `PR_REVIEW_LIST` or `PR_REVIEW_FIX`. */
export function prReviewShapeError(phase: string, value: unknown) {
  if (!isRecord(value)) return `${phase} reply must be a structured object`;
  if (phase === PR_REVIEW_LIST) {
    if (value.result === "blocked")
      return isText(value.blocker)
        ? undefined
        : 'a blocked review needs a non-empty "blocker"';
    if (value.result !== "reviewed")
      return `Unsupported review result: ${String(value.result)}; give "reviewed" or "blocked"`;
    if (!Array.isArray(value.findings))
      return "review findings must be an array";
    for (const [index, item] of value.findings.entries()) {
      const error = listedFindingError(item, index);
      if (error) return error;
    }
    return undefined;
  }
  if (value.result !== "fixed")
    return `Unsupported fix result: ${String(value.result)}; give "fixed"`;
  if (!Array.isArray(value.outcomes)) return "fix outcomes must be an array";
  for (const [index, item] of value.outcomes.entries()) {
    const error = fixOutcomeError(item, index);
    if (error) return error;
  }
  return undefined;
}

/** The findings of a list reply that passed `prReviewShapeError`. A required finding that is not confirmed is saved as
 * optional: only a confirmed one holds the pull request. */
export function listedFindings(value: Raw): ListedFinding[] {
  return (value.findings as Raw[]).map((item) => {
    const confirmed = item.confirmed === true;
    return {
      axis: item.axis as ListedFinding["axis"],
      title: String(item.title),
      path: String(item.path),
      line: typeof item.line === "number" ? item.line : null,
      body: String(item.body),
      severity:
        item.severity === "required" && confirmed ? "required" : "optional",
      confirmed,
    };
  });
}

/** The findings the fix turn is asked about, in the order it numbers them. */
export const confirmedOf = (findings: readonly ListedFinding[]) =>
  findings.filter((finding) => finding.confirmed);

/** The confirmed findings as the fix prompt shows them, numbered from 1. */
export function confirmedFindingsText(findings: readonly ListedFinding[]) {
  return confirmedOf(findings)
    .map((finding, index) => {
      const place =
        finding.line === null
          ? finding.path
          : `${finding.path}:${finding.line}`;
      return `${index + 1}. [${finding.severity}, ${finding.axis}] ${finding.title} (${place})\n${finding.body}`;
    })
    .join("\n\n");
}

/** The fix outcomes of a reply that passed `prReviewShapeError`. A number is read once, the first time; a number that is
 * not one of the `count` confirmed findings is dropped, so the reply cannot add a finding. */
export function fixOutcomes(value: Raw, count: number) {
  const outcomes = new Map<number, FixOutcome>();
  for (const item of value.outcomes as Raw[]) {
    const number = item.number as number;
    if (number > count || outcomes.has(number)) continue;
    outcomes.set(number, {
      number,
      status: item.status as FixOutcome["status"],
      ...(isText(item.reason) ? { reason: item.reason } : {}),
      ...(isText(item.commit) ? { commit: item.commit } : {}),
    });
  }
  return outcomes;
}

/** What became of the fix turn, for the findings it was asked about: its outcomes, or why it has none. */
export type FixReport =
  | {
      outcomes: Map<number, FixOutcome>;
      commits: readonly string[];
      // Set when the commits were discarded after the fix turn reported on its findings: a finding it reported fixed
      // stands unresolved with this reason, and one it left unresolved keeps its own.
      discarded?: string;
    }
  | { failure: string };

/** The result of a pull request review: the first turn's prose as `details`, and each listed finding with its
 * disposition. A finding the fix turn did not fix is `unresolved` with a reason, whatever the cause. */
export function prReviewResult({
  prose,
  findings,
  fix,
}: {
  prose: string;
  findings: readonly ListedFinding[];
  fix?: FixReport;
}) {
  let number = 0;
  const merged: ReviewFinding[] = findings.map((finding) => {
    const base = {
      axis: finding.axis,
      title: finding.title,
      path: finding.path,
      line: finding.line,
      body: finding.body,
      severity: finding.severity,
      confirmed: finding.confirmed,
    };
    if (!finding.confirmed)
      return {
        ...base,
        disposition: "unresolved",
        reason: "Not confirmed by the review, so it was not fixed.",
      };
    number += 1;
    if (!fix)
      return { ...base, disposition: "unresolved", reason: "Not fixed." };
    if ("failure" in fix)
      return { ...base, disposition: "unresolved", reason: fix.failure };
    const outcome = fix.outcomes.get(number);
    if (!outcome)
      return {
        ...base,
        disposition: "unresolved",
        reason: "The fix turn did not report on it.",
      };
    if (outcome.status === "fixed" && fix.discarded)
      return { ...base, disposition: "unresolved", reason: fix.discarded };
    if (outcome.status === "fixed") {
      const commit =
        outcome.commit && fix.commits.includes(outcome.commit)
          ? outcome.commit
          : fix.commits.at(-1);
      return {
        ...base,
        disposition: "fixed",
        ...(commit ? { commit } : {}),
      };
    }
    return {
      ...base,
      disposition: "unresolved",
      reason: outcome.reason ?? "Not fixed.",
    };
  });
  return {
    result: "reviewed" as const,
    prReview: true as const,
    details: prose,
    findings: merged,
  };
}
