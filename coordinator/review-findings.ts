// The structured findings and acceptance-criterion evidence a reviewer returns beside its prose (`reviewed` result):
// the finding set's constants and interfaces, and the cross-field checks a provider schema cannot make. The evidence
// rules are in `review-evidence.ts`; the verdict and its wording are in `review-gate.ts`.
// Defined in GLOSSARY.md under "Review finding", "Required finding" and "Disposition".

import { inertLine } from "./markers.ts";
import {
  auditError,
  readAudit,
  type AuditFlag,
  type ReviewAudit,
} from "./review-audit.ts";

export const FINDING_AXES = ["standards", "spec"] as const;
export const FINDING_SEVERITIES = ["required", "optional"] as const;
/** What kind of mistake a finding is: a closed list, so the run record can say what the implementer keeps getting
 * wrong. A finding that fits none is `other`; a finding saved without one has no type recorded. */
export const MISTAKE_TYPES = [
  "duplication-readability",
  "missing-or-vacuous-test",
  "text-out-of-step",
  "wrong-logic-or-performance",
  "request-point-not-met",
  "unhandled-input",
  "missing-interaction-or-visual-state",
  "rule-or-scope-not-followed",
  "format-or-lint",
  "other",
] as const;
export type MistakeType = (typeof MISTAKE_TYPES)[number];

export const FINDING_DISPOSITIONS = [
  "fixed",
  "declined",
  "unresolved",
] as const;
export const SETTLE_RESULTS = [
  "confirmed",
  "ruled-out",
  "blocked",
  "unanswered",
] as const;
export const CRITERION_EVIDENCE = [
  "tested",
  "inferred",
  "partial",
  "missing",
  "wrong",
  "unverified",
] as const;
/** Why an `unverified` criterion could not be checked: from the sandbox, by a person, or for want of an input. */
export const CRITERION_BARRIERS = ["sandbox", "human-step", "input"] as const;

export interface ReviewFinding {
  axis: (typeof FINDING_AXES)[number];
  title: string;
  path: string;
  line: number | null;
  body: string;
  severity: (typeof FINDING_SEVERITIES)[number];
  disposition: (typeof FINDING_DISPOSITIONS)[number];
  reason?: string;
  /** The kind of mistake the reviewer named; absent when it named none. */
  mistakeType?: MistakeType;
  /** A pull request review only: true when the review reproduced the finding or traced the whole path. */
  confirmed?: boolean;
  /** A pull request review only: the commit that fixed a `fixed` finding. */
  commit?: string;
  /** A pull request review only: the settle turn's answer to this suspicion; `unanswered` when it gave none. */
  settle?: {
    status: (typeof SETTLE_RESULTS)[number];
    reason?: string;
  };
}

/** What the settle turn said of a suspicion it did not settle, in the words the comment and the inline comment share;
 * undefined for any other finding. */
export function unsettledNote(finding: ReviewFinding): string | undefined {
  if (finding.confirmed === true) return undefined;
  if (finding.settle?.status === "blocked")
    return `Could not settle: ${inertLine(finding.settle.reason ?? "no reason given")}`;
  if (finding.settle?.status === "unanswered")
    return "The settle turn gave no answer.";
  return undefined;
}

/** A criterion's red run, as the reviewer reports it: the command, its failing exit status, and what it reverted or
 * mutated to make the test fail. */
export interface RedRun {
  command: string;
  exitCode: number;
  reverted: string;
}

export interface ReviewCriterion {
  criterion: string;
  evidence: (typeof CRITERION_EVIDENCE)[number];
  location: string;
  reason?: string;
  redRun?: RedRun;
  /** For `unverified`: why it could not be checked. Any other text is read as no barrier by `assessReview`. */
  barrier?: string;
  /** For an `unverified` row with barrier `sandbox`: the command the reviewer could not run. */
  command?: string;
  /** Set by the coordinator on an `unverified` row it rewrote to `partial`: why the attempt is not proven. */
  unproven?: string;
  /** Set by the coordinator on an `unverified` row with barrier `sandbox` whose attempt the audit proves; the gate
   * releases such a row only with it. A value in the reviewer's result is dropped (`assessReview`). */
  proven?: boolean;
  /** Set by the coordinator on a criterion the reviewer marked `tested` that it downgraded to `inferred`: why. */
  downgraded?: string;
}

/** The rung of the evidence ladder the review's screenshots reached, and for a gap its one-line reason. */
export interface ScreenshotEvidence {
  rung: "fixture-route" | "isolated-render" | "stated-gap";
  reason?: string;
}

/** The structured part of a `reviewed` result, as the functions below read it; either member may be absent. */
export interface ReviewFindingSet {
  findings?: readonly ReviewFinding[];
  criteria?: readonly ReviewCriterion[];
  /** The test files of the diff the reviewer says it read. */
  testFilesRead?: readonly string[];
  /** Set by the coordinator once it has assessed the review; absent on a review it never assessed. The values are
   * `TEST_FILE_CHECKS` in `review-gate.ts`, spelled here so this module imports nothing from the gate. */
  testFileCheck?: "read" | "unread" | "unlisted";
  /** Where the review's screenshots show the changed state; absent reads as the fixture route. */
  screenshotEvidence?: ScreenshotEvidence;
  /** The structured audit the reviewer returned; absent in a result saved before it existed (`review-audit.ts`). */
  audit?: ReviewAudit;
  /** Set by the coordinator once it has assessed the review: the flags raised over the audit. Flag-only. */
  auditFlags?: readonly AuditFlag[];
  /** A pull request review (`--review-pr`, ADR 0019): findings only, no criteria, audit or test files. Only a confirmed
   * required finding holds, and the comment's lines differ. */
  prReview?: boolean;
}

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
// A provider that must list every member gives null for one a result leaves out.
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
export const isOneOf = <T extends string>(
  list: readonly T[],
  value: unknown,
): value is T => list.includes(value as T);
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
  if (item.confirmed !== undefined && typeof item.confirmed !== "boolean")
    return `${at} confirmed must be true or false`;
  if (
    item.mistakeType !== null &&
    item.mistakeType !== undefined &&
    !isOneOf(MISTAKE_TYPES, item.mistakeType)
  )
    return `${at} mistakeType must be one of ${MISTAKE_TYPES.join(", ")}`;
  if (item.commit !== undefined && typeof item.commit !== "string")
    return `${at} commit must be a string`;
  if (
    item.settle !== undefined &&
    !(isRecord(item.settle) && isOneOf(SETTLE_RESULTS, item.settle.status))
  )
    return `${at} settle must have a status of ${SETTLE_RESULTS.join(", ")}`;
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
  for (const member of ["barrier", "command"] as const)
    if (
      item[member] !== undefined &&
      item[member] !== null &&
      typeof item[member] !== "string"
    )
      return `${at} ${member} must be a string or null`;
  if (item.redRun !== undefined && item.redRun !== null) {
    const run = item.redRun;
    if (
      !isRecord(run) ||
      !isText(run.command) ||
      !Number.isInteger(run.exitCode) ||
      !isText(run.reverted)
    )
      return `${at} redRun must have a non-empty command, an integer exitCode and a non-empty reverted`;
  }
  return undefined;
}

function testFilesError(value: Raw): string | undefined {
  const files = value.testFilesRead;
  if (files === undefined || files === null) return undefined;
  return Array.isArray(files) && files.every((file) => typeof file === "string")
    ? undefined
    : "review testFilesRead must be an array of strings";
}

/** The error text for a `reviewed` result's `findings` and `criteria`, or undefined when they fit. Both members may be
 * absent (a result from before they existed reads as none). */
export function reviewFindingsError(
  value: Record<string, unknown>,
): string | undefined {
  const filesError = testFilesError(value);
  if (filesError) return filesError;
  const auditProblem = auditError(value);
  if (auditProblem) return auditProblem;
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
  testFilesRead?: string[];
  screenshotEvidence?: ScreenshotEvidence;
  audit?: ReviewAudit;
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
        ...(isOneOf(MISTAKE_TYPES, item.mistakeType)
          ? { mistakeType: item.mistakeType }
          : {}),
        ...(typeof item.confirmed === "boolean"
          ? { confirmed: item.confirmed }
          : {}),
        ...(isText(item.commit) ? { commit: item.commit } : {}),
        ...(isRecord(item.settle) && isOneOf(SETTLE_RESULTS, item.settle.status)
          ? {
              settle: {
                status: item.settle.status,
                ...reasonOf(item.settle),
              },
            }
          : {}),
      });
  const criteria: ReviewCriterion[] = [];
  for (const item of (value.criteria ?? []) as Raw[])
    if (isOneOf(CRITERION_EVIDENCE, item.evidence))
      criteria.push({
        criterion: String(item.criterion),
        evidence: item.evidence,
        location: String(item.location),
        ...reasonOf(item),
        ...(isText(item.barrier) ? { barrier: item.barrier } : {}),
        ...(isText(item.command) ? { command: item.command } : {}),
        ...(isRecord(item.redRun)
          ? {
              redRun: {
                command: String(item.redRun.command),
                exitCode: Number(item.redRun.exitCode),
                reverted: String(item.redRun.reverted),
              },
            }
          : {}),
      });
  const audit = readAudit(value);
  const evidence = isRecord(value.screenshotEvidence)
    ? value.screenshotEvidence
    : {};
  const rung = evidence.rung;
  return {
    findings,
    criteria,
    // A missing or invalid field is the fixture route, with no reason.
    ...(rung === "isolated-render" || rung === "stated-gap"
      ? {
          screenshotEvidence: {
            rung,
            ...(rung === "stated-gap" && isText(evidence.reason)
              ? { reason: evidence.reason }
              : {}),
          },
        }
      : {}),
    ...(audit ? { audit } : {}),
    ...(Array.isArray(value.testFilesRead)
      ? { testFilesRead: value.testFilesRead.map(String) }
      : {}),
  };
}
