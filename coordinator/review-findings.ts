// The structured findings and acceptance-criterion evidence a reviewer returns beside its prose (`reviewed` result), and
// the coordinator's rules over them: the cross-field checks a provider schema cannot make, the gate that holds a pull
// request as a draft, the counts a run record keeps, and the "Check before merging" section built from them.
// Defined in GLOSSARY.md under "Review finding", "Required finding" and "Disposition".

import { commandFailed, type ModelCommand } from "./model-commands.ts";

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
  /** Set by the coordinator on a criterion the reviewer marked `tested` that it downgraded to `inferred`: why. */
  downgraded?: string;
}

/** The structured part of a `reviewed` result, as the functions below read it; either member may be absent. */
export interface ReviewFindingSet {
  findings?: readonly ReviewFinding[];
  criteria?: readonly ReviewCriterion[];
  /** The test files of the diff the reviewer says it read. */
  testFilesRead?: readonly string[];
  /** Set by the coordinator once it has assessed the review; absent on a review it never assessed. */
  testFileCheck?: TestFileCheck;
}

/** What the coordinator found when it checked the review against the diff's test files: `read` (the diff has none, or
 * the review recorded reading them), `unread` (the diff has some and the review recorded none read) or `unlisted` (the
 * diff's test files could not be listed, so the check did not run). */
export const TEST_FILE_CHECKS = ["read", "unread", "unlisted"] as const;
export type TestFileCheck = (typeof TEST_FILE_CHECKS)[number];

/** A saved value as a test-file check, or undefined when it is none (a record saved before the check existed). */
export const testFileCheckOf = (value: unknown) =>
  TEST_FILE_CHECKS.find((check) => check === value);

/** The counts a review's run record keeps, so the gate can be tuned after a number of gated runs. */
export interface ReviewGate {
  /** The findings the review submitted, and how many of them it marked fixed: what a review's yield is compared on. */
  findings: number;
  fixed: number;
  requiredUnresolved: number;
  optionalDeclined: number;
  inferredDeferred: number;
  /** Criteria the reviewer marked `tested` that the coordinator downgraded for want of a proven red run. */
  downgradedTested: number;
  /** `inferred` criteria whose reason names no specific barrier. */
  unnamedBarriers: number;
  /** No fixes and every criterion `inferred`: surfaced for a human, not held. */
  allInferred: boolean;
  /** Whether the review read the diff's test files; `unlisted` is also what a review never assessed records. */
  testFileCheck: TestFileCheck;
  held: boolean;
}

/** A gate as read back from saved state: `findings` and `fixed` are absent from one saved before they were kept. */
export type SavedReviewGate = Omit<ReviewGate, "findings" | "fixed"> &
  Partial<Pick<ReviewGate, "findings" | "fixed">>;

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
// A provider that must list every member gives null for one a result leaves out.
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isOneOf = <T extends string>(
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
  return {
    findings,
    criteria,
    ...(Array.isArray(value.testFilesRead)
      ? { testFilesRead: value.testFilesRead.map(String) }
      : {}),
  };
}

// The rule for a barrier, stated: an `inferred` reason names no barrier when it only says a test is missing (a word of
// absence beside "test", "tested", "coverage" or "covered") and has none of the words that say what stands in the way
// ("only", "through", "requires", "harness", "credentials", "network" ...). A reason that says neither is not flagged.
const MISSING_TEST =
  /\b(?:no|without|lacks?|missing|not)\b[^.]*\b(?:tests?|tested|coverage|covered)\b|\buntested\b/iu;
const BARRIER_WORD =
  /\b(?:only|through|via|behind|requires?|needs?|depends?|cannot|can't|unreachable|reachable|harness|credentials?|network|external|live|sandbox|environment|inaccessible)\b/iu;
const reasonNamesNoBarrier = (reason: string | undefined) =>
  reason !== undefined &&
  MISSING_TEST.test(reason) &&
  !BARRIER_WORD.test(reason);

/** Whether a path is a test file: a `.test.` or `.spec.` file, a `_test` or `test_` file, or one under a test directory. */
export const isTestPath = (path: string) =>
  /(?:^|\/)(?:tests?|__tests__)\//u.test(path) ||
  /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path) ||
  /_test\.[a-z]+$/u.test(path) ||
  /(?:^|\/)test_[^/]*$/u.test(path);

/** What the coordinator knows that the review does not say: the commands the review session ran (absent when the
 * record is unavailable, in which case no `tested` criterion can be proven and each is downgraded) and the diff's test
 * files (absent when the diff could not be listed). */
export interface ReviewEvidence {
  commands?: readonly ModelCommand[];
  diffTestFiles?: readonly string[];
}

const LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*/u;
// A trailing redirect (`2>&1`, `> out.log`) leaves the exit code as it was; a pipe does not (the last command's wins).
const TRAILING_REDIRECT = /(?:\s+\d*>&\d+|\s*\d?>>?\s*[^\s;&|<>]+)+\s*$/u;
// A command that chains, pipes or backgrounds another is not a run of the test command it contains.
const SHELL_CHAINING = /[;&|\n]/u;

// The command as the test it runs: a leading `cd <dir> &&` and surrounding whitespace stripped, or undefined when what
// is left chains another command (`false && npm test`, `a; npm test`, `npm test | tail`).
function bareTestCommand(command: string): string | undefined {
  const bare = command
    .trim()
    .replace(LEADING_CD, "")
    .replace(TRAILING_REDIRECT, "")
    .trim();
  return SHELL_CHAINING.test(bare) ? undefined : bare;
}

// Why a `tested` criterion is not proven red, or undefined when it is. A heuristic: the record holds the named command
// failing, then the same command passing. It cannot see what the reviewer reverted, since a revert made with the Edit
// tool is invisible to the command record, so no mutation step is required.
function redRunGap(
  item: ReviewCriterion,
  commands: readonly ModelCommand[] | undefined,
): string | undefined {
  const run = item.redRun;
  if (!run)
    return "no recorded red run (the command, its failing exit status and what was reverted or mutated)";
  if (run.exitCode === 0)
    return "the recorded red run did not exit with a failing status";
  if (!commands) return "command record unavailable";
  const wanted = bareTestCommand(run.command) ?? run.command.trim();
  const ran = commands.flatMap((entry, index) =>
    bareTestCommand(entry.command) === wanted ? [{ entry, index }] : [],
  );
  const red = ran.find(({ entry }) => commandFailed(entry));
  const restored = red
    ? ran.some(({ entry, index }) => index > red.index && !commandFailed(entry))
    : false;
  return red && restored
    ? undefined
    : `the command record shows no failing run of \`${wanted}\` followed by a passing run`;
}

/** The review as the coordinator holds it: a `tested` criterion without a proven red run becomes `inferred`, with
 * the reason it was downgraded (the self-report alone never proves one, so an unavailable command record downgrades
 * every `tested` criterion), a review that recorded no test files over a diff that has some is marked, and so is a
 * diff whose test files could not be listed. */
export function assessReview(
  review: ReviewFindingSet,
  { commands, diffTestFiles }: ReviewEvidence = {},
): ReviewFindingSet & { criteria: ReviewCriterion[] } {
  const assess = (item: ReviewCriterion): ReviewCriterion => {
    const gap =
      item.evidence === "tested" ? redRunGap(item, commands) : undefined;
    return gap === undefined
      ? item
      : {
          ...item,
          evidence: "inferred",
          reason: item.reason ?? gap,
          downgraded: gap,
        };
  };
  return {
    ...review,
    criteria: (review.criteria ?? []).map(assess),
    testFileCheck: testFileCheckOfDiff(diffTestFiles, review.testFilesRead),
  };
}

function testFileCheckOfDiff(
  diffTestFiles: readonly string[] | undefined,
  testFilesRead: readonly string[] | undefined,
): TestFileCheck {
  if (diffTestFiles === undefined) return "unlisted";
  return diffTestFiles.length > 0 && (testFilesRead?.length ?? 0) === 0
    ? "unread"
    : "read";
}

const UNMET_EVIDENCE: readonly string[] = ["partial", "missing", "wrong"];

/** What the review left: the unresolved required findings and unmet criteria that hold the pull request, and what it
 * declined or deferred with a reason. */
export function reviewOutcome({
  findings = [],
  criteria = [],
  testFileCheck,
}: ReviewFindingSet) {
  const unresolvedFindings = findings.filter(
    (finding) =>
      finding.severity === "required" && finding.disposition === "unresolved",
  );
  const unmetCriteria = criteria.filter((item) =>
    UNMET_EVIDENCE.includes(item.evidence),
  );
  const fixedFindings = findings.filter(
    (finding) => finding.disposition === "fixed",
  );
  const declinedFindings = findings.filter(
    (finding) => finding.disposition === "declined",
  );
  const deferredCriteria = criteria.filter(
    (item) => item.evidence === "inferred",
  );
  const downgradedCriteria = deferredCriteria.filter((item) => item.downgraded);
  const unnamedBarriers = deferredCriteria.filter(
    (item) => !item.downgraded && reasonNamesNoBarrier(item.reason),
  );
  // Every criterion counts as material. A review that fixed something did work the criteria do not show.
  const allInferred =
    criteria.length > 0 &&
    deferredCriteria.length === criteria.length &&
    fixedFindings.length === 0;
  return {
    fixedFindings,
    unresolvedFindings,
    unmetCriteria,
    declinedFindings,
    deferredCriteria,
    downgradedCriteria,
    unnamedBarriers,
    plainDeferredCriteria: deferredCriteria.filter(
      (item) =>
        !downgradedCriteria.includes(item) && !unnamedBarriers.includes(item),
    ),
    allInferred,
    testFileCheck: testFileCheckOf(testFileCheck),
    held: unresolvedFindings.length + unmetCriteria.length > 0,
  };
}

export function reviewGateOf(review: ReviewFindingSet): ReviewGate {
  const outcome = reviewOutcome(review);
  return {
    findings: review.findings?.length ?? 0,
    fixed: outcome.fixedFindings.length,
    requiredUnresolved: outcome.unresolvedFindings.length,
    optionalDeclined: outcome.declinedFindings.filter(
      (finding) => finding.severity === "optional",
    ).length,
    inferredDeferred: outcome.deferredCriteria.length,
    downgradedTested: outcome.downgradedCriteria.length,
    unnamedBarriers: outcome.unnamedBarriers.length,
    allInferred: outcome.allInferred,
    testFileCheck: outcome.testFileCheck ?? "unlisted",
    held: outcome.held,
  };
}

const place = (finding: ReviewFinding) =>
  finding.line === null ? finding.path : `${finding.path}:${finding.line}`;

/** The unresolved findings and unmet criteria, one line each. */
export function unresolvedLines(review: ReviewFindingSet): string[] {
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
export function checkBeforeMergingLines(review: ReviewFindingSet): string[] {
  const {
    declinedFindings,
    plainDeferredCriteria,
    downgradedCriteria,
    unnamedBarriers,
    allInferred,
    testFileCheck,
  } = reviewOutcome(review);
  const lines = [
    ...unresolvedLines(review),
    ...downgradedCriteria.map(
      (item) =>
        `- Downgraded from tested to inferred: ${item.criterion} (${item.location}): ${item.downgraded}`,
    ),
    ...(allInferred
      ? [
          "- Flagged: the review made no fixes and every criterion is inferred, so no test was seen failing; a human should check.",
        ]
      : []),
    ...(testFileCheck === "unread"
      ? [
          "- Flagged: the diff has test files and the review recorded no test files read.",
        ]
      : []),
    ...(testFileCheck === "unlisted"
      ? [
          "- Not checked: could not list the diff's test files, so whether the review read them is unknown.",
        ]
      : []),
    ...unnamedBarriers.map(
      (item) =>
        `- Flagged (inferred, names no barrier): ${item.criterion} (${item.location}): ${item.reason}`,
    ),
    ...declinedFindings.map(
      (finding) =>
        `- Declined (${finding.severity}, ${finding.axis}): ${finding.title} (${place(finding)}): ${finding.reason}`,
    ),
    ...plainDeferredCriteria.map(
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
