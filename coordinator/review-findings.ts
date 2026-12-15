// The structured findings and acceptance-criterion evidence a reviewer returns beside its prose (`reviewed` result), and
// the coordinator's rules over them: the cross-field checks a provider schema cannot make, the gate that holds a pull
// request as a draft, the counts a run record keeps, and the "Check before merging" section built from them.
// Defined in GLOSSARY.md under "Review finding", "Required finding" and "Disposition".

export const FINDING_AXES = ["standards", "spec"] as const;
export const FINDING_SEVERITIES = ["required", "optional"] as const;
export const FINDING_DISPOSITIONS = [
  "fixed",
  "declined",
  "unresolved",
] as const;
export const CRITERION_EVIDENCE = [
  "tested",
  "inferred",
  "partial",
  "missing",
  "wrong",
] as const;

export interface ReviewFinding {
  axis: (typeof FINDING_AXES)[number];
  title: string;
  path: string;
  line: number | null;
  body: string;
  severity: (typeof FINDING_SEVERITIES)[number];
  disposition: (typeof FINDING_DISPOSITIONS)[number];
  reason?: string;
}

export interface ReviewCriterion {
  criterion: string;
  evidence: (typeof CRITERION_EVIDENCE)[number];
  location: string;
  reason?: string;
}

/** The counts a review's run record keeps, so the gate can be tuned after a number of gated runs. */
export interface ReviewGate {
  requiredUnresolved: number;
  optionalDeclined: number;
  inferredDeferred: number;
  held: boolean;
}

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isOneOf = <T extends string>(
  list: readonly T[],
  value: unknown,
): value is T => list.includes(value as T);
// A provider that must list every member gives null for one a result leaves out.
const hasReason = (item: Raw) => isText(item.reason);

function findingError(item: unknown, index: number): string | undefined {
  const at = `review findings[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!isOneOf(FINDING_AXES, item.axis))
    return `${at} axis must be one of ${FINDING_AXES.join(", ")}`;
  for (const key of ["title", "path", "body"])
    if (!isText(item[key])) return `${at} ${key} must be a non-empty string`;
  if (
    item.line !== null &&
    item.line !== undefined &&
    !(Number.isInteger(item.line) && (item.line as number) > 0)
  )
    return `${at} line must be a positive integer or null`;
  if (!isOneOf(FINDING_SEVERITIES, item.severity))
    return `${at} severity must be one of ${FINDING_SEVERITIES.join(", ")}`;
  if (!isOneOf(FINDING_DISPOSITIONS, item.disposition))
    return `${at} disposition must be one of ${FINDING_DISPOSITIONS.join(", ")}`;
  if (item.severity === "required" && item.disposition === "declined")
    return `${at} is required, so it cannot be declined: fix it or leave it unresolved with a reason`;
  if (item.disposition !== "fixed" && !hasReason(item))
    return `${at} is ${item.disposition} and needs a non-empty reason`;
  return undefined;
}

function criterionError(item: unknown, index: number): string | undefined {
  const at = `review criteria[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!isText(item.criterion))
    return `${at} criterion must be a non-empty string`;
  if (!isOneOf(CRITERION_EVIDENCE, item.evidence))
    return `${at} evidence must be one of ${CRITERION_EVIDENCE.join(", ")}`;
  if (typeof item.location !== "string")
    return `${at} location must be a string`;
  if (item.evidence !== "tested" && !hasReason(item))
    return `${at} is ${item.evidence} and needs a non-empty reason`;
  return undefined;
}

/** The error text for a `reviewed` result's `findings` and `criteria`, or undefined when they fit. Both members may be
 * absent (a result from before they existed reads as none). */
export function reviewFindingsError(
  value: Record<string, unknown>,
): string | undefined {
  for (const [name, check] of [
    ["findings", findingError],
    ["criteria", criterionError],
  ] as const) {
    const list = value[name];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `review ${name} must be an array`;
    for (const [index, item] of list.entries()) {
      const error = check(item, index);
      if (error) return error;
    }
  }
  return undefined;
}

// The validated members, built member by member (a null reason reads as none, a missing line as null).
export function readReviewFindings(value: Record<string, unknown>): {
  findings: ReviewFinding[];
  criteria: ReviewCriterion[];
} {
  const error = reviewFindingsError(value);
  if (error) throw new Error(error);
  const reasonOf = (item: Raw) =>
    isText(item.reason) ? { reason: item.reason } : {};
  const findings: ReviewFinding[] = [];
  for (const item of (value.findings ?? []) as Raw[])
    if (
      isOneOf(FINDING_AXES, item.axis) &&
      isOneOf(FINDING_SEVERITIES, item.severity) &&
      isOneOf(FINDING_DISPOSITIONS, item.disposition)
    )
      findings.push({
        axis: item.axis,
        title: String(item.title),
        path: String(item.path),
        line: typeof item.line === "number" ? item.line : null,
        body: String(item.body),
        severity: item.severity,
        disposition: item.disposition,
        ...reasonOf(item),
      });
  const criteria: ReviewCriterion[] = [];
  for (const item of (value.criteria ?? []) as Raw[])
    if (isOneOf(CRITERION_EVIDENCE, item.evidence))
      criteria.push({
        criterion: String(item.criterion),
        evidence: item.evidence,
        location: String(item.location),
        ...reasonOf(item),
      });
  return { findings, criteria };
}

const UNMET: readonly string[] = ["partial", "missing", "wrong"];

/** What the review left: the unresolved required findings and unmet criteria that hold the pull request, and what it
 * declined or deferred with a reason. */
export function reviewOutcome({
  findings = [],
  criteria = [],
}: {
  findings?: readonly ReviewFinding[];
  criteria?: readonly ReviewCriterion[];
}) {
  const unresolvedFindings = findings.filter(
    (finding) =>
      finding.severity === "required" && finding.disposition === "unresolved",
  );
  const unmetCriteria = criteria.filter((item) =>
    UNMET.includes(item.evidence),
  );
  const declinedFindings = findings.filter(
    (finding) => finding.disposition === "declined",
  );
  const deferredCriteria = criteria.filter(
    (item) => item.evidence === "inferred",
  );
  return {
    unresolvedFindings,
    unmetCriteria,
    declinedFindings,
    deferredCriteria,
    held: unresolvedFindings.length + unmetCriteria.length > 0,
  };
}

export function reviewGateOf(review: {
  findings?: readonly ReviewFinding[];
  criteria?: readonly ReviewCriterion[];
}): ReviewGate {
  const outcome = reviewOutcome(review);
  return {
    requiredUnresolved: outcome.unresolvedFindings.length,
    optionalDeclined: outcome.declinedFindings.filter(
      (finding) => finding.severity === "optional",
    ).length,
    inferredDeferred: outcome.deferredCriteria.length,
    held: outcome.held,
  };
}

const place = (finding: ReviewFinding) =>
  finding.line === null ? finding.path : `${finding.path}:${finding.line}`;

/** The unresolved findings and unmet criteria, one line each. */
export function unresolvedLines(review: {
  findings?: readonly ReviewFinding[];
  criteria?: readonly ReviewCriterion[];
}): string[] {
  const { unresolvedFindings, unmetCriteria } = reviewOutcome(review);
  return [
    ...unresolvedFindings.map(
      (finding) =>
        `- Unresolved (${finding.severity}, ${finding.axis}): ${finding.title} (${place(finding)}): ${finding.reason ?? finding.body}`,
    ),
    ...unmetCriteria.map(
      (item) =>
        `- Unmet criterion (${item.evidence}): ${item.criterion}${item.reason ? `: ${item.reason}` : ""}`,
    ),
  ];
}

/** The "Check before merging" lines, built from the structured result: unresolved items, then declined findings with
 * their reasons, then deferred `inferred` criteria with their reasons. An empty review says so. */
export function checkBeforeMergingLines(review: {
  findings?: readonly ReviewFinding[];
  criteria?: readonly ReviewCriterion[];
}): string[] {
  const { declinedFindings, deferredCriteria } = reviewOutcome(review);
  const lines = [
    ...unresolvedLines(review),
    ...declinedFindings.map(
      (finding) =>
        `- Declined (${finding.severity}, ${finding.axis}): ${finding.title} (${place(finding)}): ${finding.reason}`,
    ),
    ...deferredCriteria.map(
      (item) =>
        `- Deferred (inferred): ${item.criterion} (${item.location}): ${item.reason}`,
    ),
  ];
  return lines.length
    ? lines
    : [
        "Nothing to check: the review left nothing unresolved, declined or deferred.",
      ];
}
