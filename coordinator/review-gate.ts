// The review gate's one home: the `ReviewGate` type, the table that gives each field its kind and its default for a
// record saved before the field existed, the normaliser every reader of a saved gate goes through, and the status
// line's sentence. A new gate field is added to `GATE_FIELDS` and read from here; nothing hand-copies the list. It also holds the review's
// verdict (`reviewOutcome`, `reviewGateOf`) and its wording (`unresolvedLines`, `checkBeforeMergingLines`).

import {
  countFlags,
  type AuditFlag,
  type AuditFlagKind,
} from "./review-audit.ts";
import {
  FINDING_SEVERITIES,
  isOneOf,
  MISTAKE_TYPES,
  unsettledNote,
  type MistakeType,
  type ReviewCriterion,
  type ReviewFinding,
  type ReviewFindingSet,
} from "./review-findings.ts";

/** What the coordinator found when it checked the review against the diff's test files: `read` (the diff has none, or
 * the review recorded reading them), `unread` (the diff has some and the review recorded none read) or `unlisted` (the
 * diff's test files could not be listed, so the check did not run). */
export const TEST_FILE_CHECKS = ["read", "unread", "unlisted"] as const;
export type TestFileCheck = (typeof TEST_FILE_CHECKS)[number];

/** A saved value as a test-file check, or undefined when it is none (a record saved before the check existed). */
export const testFileCheckOf = (value: unknown) =>
  TEST_FILE_CHECKS.find((check) => check === value);

/** One fix as the run record keeps it: the severity the reviewer gave the finding (`required` or `optional`, what the
 * reviewer said and not a must-fix rating) and its mistake type. Each is `null` when the finding or the saved record
 * did not give a valid one: not recorded, never `optional` or `other`. */
export interface GateFix {
  severity: ReviewFinding["severity"] | null;
  mistakeType: MistakeType | null;
}

/** The counts a review's run record keeps, so the gate can be tuned after a number of gated runs. */
export interface ReviewGate {
  /** The findings the review submitted, and how many of them it marked fixed: what a review's yield is compared on. */
  findings: number;
  fixed: number;
  /** Each fixed finding's severity and mistake type; `null` in a record saved before they were kept. */
  fixes: GateFix[] | null;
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
  /** The audit's flags (`review-audit.ts`), flag-only: the review returned no audit (0 or 1). */
  auditMissing: number;
  /** Commands the audit names that the session's command record lacks. */
  auditUnrecordedCommands: number;
  /** Audit commands not cross-checked because the command record was unavailable. */
  auditUnchecked: number;
  /** An empty risks table, or an empty claims table over a pull request body with text. */
  auditEmptyTables: number;
  auditRefutedClaims: number;
  auditUnresolvedDefects: number;
  auditCouldNotRun: number;
  /** Claim, risk or red rows without their evidence or probe, or a risk naming no `file:line`. */
  auditRowsWithoutEvidence: number;
  /** Added test files with neither a `red` row nor a `couldNotRun` row. */
  auditNoRedEvidence: number;
  /** The same-session correction turns the review needed (pull request text, an invalid result or the audit's gaps; a
   * resumed continuation for a missing result is not one); `null` in a record saved before it was kept. */
  repairs: number | null;
  held: boolean;
}

/** A gate as read back from saved state: `findings`, `fixed` and `fixes` are absent from one saved before they were
 * kept. */
export type SavedReviewGate = Omit<
  ReviewGate,
  "findings" | "fixed" | "fixes" | "repairs" | AuditGateField
> &
  Partial<
    Pick<
      ReviewGate,
      "findings" | "fixed" | "fixes" | "repairs" | AuditGateField
    >
  >;

/** The gate's audit counts, which a record saved before the audit existed lacks. */
type AuditGateField =
  | "auditMissing"
  | "auditUnrecordedCommands"
  | "auditUnchecked"
  | "auditEmptyTables"
  | "auditRefutedClaims"
  | "auditUnresolvedDefects"
  | "auditCouldNotRun"
  | "auditRowsWithoutEvidence"
  | "auditNoRedEvidence";

/** A saved gate with every field filled: `findings` and `fixed` stay `null` when the record never kept them. */
export type NormalisedReviewGate = Omit<
  ReviewGate,
  "findings" | "fixed" | "repairs"
> & {
  findings: number | null;
  fixed: number | null;
  repairs: number | null;
};

type GateField = keyof ReviewGate;

type FieldSpec =
  | { kind: "count"; fallback: number | null }
  | { kind: "boolean" }
  | { kind: "testFileCheck"; fallback: TestFileCheck }
  | { kind: "fixes" };

/** Each gate field's kind and the value a record saved before the field existed reads as. `held` has no fallback: a
 * saved gate whose `held` is not a boolean was never reviewed. */
export const GATE_FIELDS: Record<GateField, FieldSpec> = {
  findings: { kind: "count", fallback: null },
  fixed: { kind: "count", fallback: null },
  fixes: { kind: "fixes" },
  requiredUnresolved: { kind: "count", fallback: 0 },
  optionalDeclined: { kind: "count", fallback: 0 },
  inferredDeferred: { kind: "count", fallback: 0 },
  downgradedTested: { kind: "count", fallback: 0 },
  unnamedBarriers: { kind: "count", fallback: 0 },
  allInferred: { kind: "boolean" },
  testFileCheck: { kind: "testFileCheck", fallback: "unlisted" },
  auditMissing: { kind: "count", fallback: 0 },
  auditUnrecordedCommands: { kind: "count", fallback: 0 },
  auditUnchecked: { kind: "count", fallback: 0 },
  auditEmptyTables: { kind: "count", fallback: 0 },
  auditRefutedClaims: { kind: "count", fallback: 0 },
  auditUnresolvedDefects: { kind: "count", fallback: 0 },
  auditCouldNotRun: { kind: "count", fallback: 0 },
  auditRowsWithoutEvidence: { kind: "count", fallback: 0 },
  auditNoRedEvidence: { kind: "count", fallback: 0 },
  repairs: { kind: "count", fallback: null },
  held: { kind: "boolean" },
};

export const GATE_FIELD_NAMES = Object.keys(GATE_FIELDS) as GateField[];

const savedCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

const oneOf = <T extends string>(list: readonly T[], value: unknown) =>
  isOneOf(list, value) ? value : null;

/** A saved `fixes` list read entry by entry through the closed lists; null when it is not a list. */
const savedFixes = (value: unknown): GateFix[] | null =>
  Array.isArray(value)
    ? value.map((entry: unknown) => {
        const item =
          entry && typeof entry === "object"
            ? (entry as Record<string, unknown>)
            : {};
        return {
          severity: oneOf(FINDING_SEVERITIES, item.severity),
          mistakeType: oneOf(MISTAKE_TYPES, item.mistakeType),
        };
      })
    : null;

function savedField(spec: FieldSpec, value: unknown) {
  switch (spec.kind) {
    case "count":
      return savedCount(value) ?? spec.fallback;
    case "boolean":
      return value === true;
    case "testFileCheck":
      return testFileCheckOf(value) ?? spec.fallback;
    case "fixes":
      return savedFixes(value);
  }
}

/** The gate a review builds: exactly the table's fields, in the table's order. */
export function assembleReviewGate(values: ReviewGate): ReviewGate {
  const gate: Partial<Record<GateField, unknown>> = {};
  for (const name of GATE_FIELD_NAMES) gate[name] = values[name];
  return gate as ReviewGate;
}

/** A saved gate with each field read through the table, or null when the record holds no gate (`held` is not a
 * boolean): that run was not reviewed. */
export function savedReviewGate(saved: unknown): NormalisedReviewGate | null {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return null;
  const raw: Record<string, unknown> = { ...saved };
  if (typeof raw.held !== "boolean") return null;
  const gate: Partial<Record<GateField, unknown>> = {};
  for (const name of GATE_FIELD_NAMES)
    gate[name] = savedField(GATE_FIELDS[name], raw[name]);
  return gate as NormalisedReviewGate;
}

/** The status line's sentence: the gate's counts and whether it held. Reads a normalised gate, so a field an old
 * record lacks reads as its default. */
export function reviewGateSentence(gate: NormalisedReviewGate) {
  return `Required findings unresolved: ${gate.requiredUnresolved}; optional findings declined: ${gate.optionalDeclined}; inferred criteria deferred: ${gate.inferredDeferred}; tested criteria downgraded: ${gate.downgradedTested}; inferred without a named barrier: ${gate.unnamedBarriers}; held: ${gate.held ? "yes" : "no"}.`;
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

const UNMET_EVIDENCE: readonly string[] = ["partial", "missing", "wrong"];
// An `unverified` row does not hold the pull request when its barrier is `human-step`, or `sandbox` with the
// coordinator's `proven` mark; any other (`input`, none, unknown, an unproven `sandbox`) does.
const isUnverified = (item: ReviewCriterion) => item.evidence === "unverified";
const isReleased = (item: ReviewCriterion) =>
  isUnverified(item) &&
  (item.barrier === "human-step" ||
    (item.barrier === "sandbox" && item.proven === true));

/** What the review left: the unresolved required findings and unmet criteria that hold the pull request, and what it
 * declined or deferred with a reason. */
export function reviewOutcome({
  findings = [],
  criteria = [],
  testFileCheck,
  auditFlags = [],
  prReview = false,
}: ReviewFindingSet) {
  // A pull request review holds only for a finding it confirmed; the coordinator saves an unconfirmed one as optional.
  const unresolvedFindings = findings.filter(
    (finding) =>
      finding.severity === "required" &&
      finding.disposition === "unresolved" &&
      (!prReview || finding.confirmed === true),
  );
  const unmetCriteria = criteria.filter(
    (item) =>
      UNMET_EVIDENCE.includes(item.evidence) ||
      (isUnverified(item) && !isReleased(item)),
  );
  const unverifiedCriteria = criteria.filter(isReleased);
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
    unverifiedCriteria,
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
    auditFlags,
    prReview,
    held: unresolvedFindings.length + unmetCriteria.length > 0,
  };
}

const auditCount = (
  flags: readonly AuditFlag[] | undefined,
  kind: AuditFlagKind,
) => countFlags(flags, kind);

/** The gate's record of what the review fixed: how many findings, and each one's severity and mistake type. */
export function gateFixesOf(
  findings: readonly ReviewFinding[],
): Pick<ReviewGate, "fixed" | "fixes"> {
  const fixes = findings
    .filter((finding) => finding.disposition === "fixed")
    .map((finding) => ({
      severity: finding.severity,
      mistakeType: finding.mistakeType ?? null,
    }));
  return { fixed: fixes.length, fixes };
}

export function reviewGateOf(
  review: ReviewFindingSet,
  repairs: number | null = null,
): ReviewGate {
  const outcome = reviewOutcome(review);
  return assembleReviewGate({
    findings: review.findings?.length ?? 0,
    ...gateFixesOf(review.findings ?? []),
    requiredUnresolved: outcome.unresolvedFindings.length,
    optionalDeclined: outcome.declinedFindings.filter(
      (finding) => finding.severity === "optional",
    ).length,
    inferredDeferred: outcome.deferredCriteria.length,
    downgradedTested: outcome.downgradedCriteria.length,
    unnamedBarriers: outcome.unnamedBarriers.length,
    allInferred: outcome.allInferred,
    testFileCheck: outcome.testFileCheck ?? "unlisted",
    auditMissing: auditCount(outcome.auditFlags, "missing"),
    auditUnrecordedCommands: auditCount(
      outcome.auditFlags,
      "unrecordedCommand",
    ),
    auditUnchecked: auditCount(outcome.auditFlags, "commandsUnchecked"),
    auditEmptyTables: auditCount(outcome.auditFlags, "emptyTable"),
    auditRefutedClaims: auditCount(outcome.auditFlags, "refutedClaim"),
    auditUnresolvedDefects: auditCount(outcome.auditFlags, "unresolvedDefect"),
    auditCouldNotRun: auditCount(outcome.auditFlags, "couldNotRun"),
    auditRowsWithoutEvidence: auditCount(
      outcome.auditFlags,
      "rowWithoutEvidence",
    ),
    auditNoRedEvidence: auditCount(outcome.auditFlags, "noRedEvidence"),
    repairs,
    held: outcome.held,
  });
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
        `- Unmet criterion (${item.evidence}): ${item.criterion}${item.reason ? `: ${item.reason}` : ""}${item.unproven ? ` (not proven: ${item.unproven})` : ""}`,
    ),
  ];
}

/** The "Check before merging" lines of a pull request review: every finding it did not fix, the ones that hold first,
 * then the suspicions, then the minor ones. It was never asked for an audit, test files or criteria, so none is flagged. */
function prReviewCheckLines(review: ReviewFindingSet): string[] {
  const { unresolvedFindings } = reviewOutcome(review);
  const open = (review.findings ?? []).filter(
    (finding) =>
      finding.disposition !== "fixed" &&
      !unresolvedFindings.includes(finding) &&
      finding.settle?.status !== "ruled-out",
  );
  // What the settle turn said of a suspicion it could not settle; any other finding says why it was not fixed.
  const afterBody = (finding: ReviewFinding) => {
    const note = unsettledNote(finding);
    if (note) return ` ${note}`;
    return finding.reason ? ` Not fixed: ${finding.reason}` : "";
  };
  const line = (label: string, finding: ReviewFinding) =>
    `- ${label} (${finding.severity}, ${finding.axis}): ${finding.title} (${place(finding)}): ${finding.body}${afterBody(finding)}`;
  const lines = [
    ...unresolvedLines(review),
    ...open
      .filter((finding) => finding.confirmed !== true)
      .map((finding) => line("Suspected, not confirmed", finding)),
    ...open
      .filter((finding) => finding.confirmed === true)
      .map((finding) => line("Minor", finding)),
  ];
  return lines;
}

/** The suspicions the settle turn ruled out, one line each with the reason it gave. They need no action. */
export function ruledOutFindingLines(review: ReviewFindingSet): string[] {
  return (review.findings ?? [])
    .filter((finding) => finding.settle?.status === "ruled-out")
    .map(
      (finding) =>
        `- ${finding.title} (${place(finding)}): ${finding.settle?.reason ?? "no reason given"}`,
    );
}

/** The findings a pull request review fixed, one line each with the commit that fixed it. */
export function fixedFindingLines(review: ReviewFindingSet): string[] {
  return (review.findings ?? [])
    .filter((finding) => finding.disposition === "fixed")
    .map(
      (finding) =>
        `- ${finding.title} (${place(finding)})${finding.commit ? `, commit ${finding.commit}` : ""}`,
    );
}

/** The review's "Check before merging" lines in two parts: `needsAction` holds what a person acts on (unresolved findings and
 * unmet criteria, criteria that could not be verified, declined findings, refuted claims and unresolved defects, and one
 * line summing up the `inferred` criteria by default), `processFlags` how the review was carried out (downgraded, deferred and
 * barrier-less criteria, the all-inferred and test-file lines, every other audit flag). */
export function checkBeforeMergingParts(
  review: ReviewFindingSet,
  includeInferredSummary = true,
): {
  needsAction: string[];
  emptyLine: string;
  processFlags: string[];
} {
  if (review.prReview)
    return {
      needsAction: prReviewCheckLines(review),
      emptyLine:
        "Nothing left to check: the review found nothing it did not fix.",
      processFlags: [],
    };
  const {
    unverifiedCriteria,
    declinedFindings,
    deferredCriteria,
    plainDeferredCriteria,
    downgradedCriteria,
    unnamedBarriers,
    allInferred,
    testFileCheck,
    auditFlags,
  } = reviewOutcome(review);
  const heldKinds: readonly AuditFlagKind[] = [
    "refutedClaim",
    "unresolvedDefect",
  ];
  const criteriaCount = review.criteria?.length ?? 0;
  const needsAction = [
    ...unresolvedLines(review),
    ...unverifiedCriteria.map(
      (item) =>
        `- Could not verify (${item.barrier}): ${item.criterion}: ${item.reason}`,
    ),
    ...auditFlags
      .filter((item) => heldKinds.includes(item.kind))
      .map((item) => item.line),
    ...declinedFindings.map(
      (finding) =>
        `- Declined (${finding.severity}, ${finding.axis}): ${finding.title} (${place(finding)}): ${finding.reason}`,
    ),
  ];
  const processFlags = [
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
    ...auditFlags
      .filter((item) => !heldKinds.includes(item.kind))
      .map((item) => item.line),
    ...unnamedBarriers.map(
      (item) =>
        `- Flagged (inferred, names no barrier): ${item.criterion} (${item.location}): ${item.reason}`,
    ),
    ...plainDeferredCriteria.map(
      (item) =>
        `- Deferred (inferred): ${item.criterion} (${item.location}): ${item.reason}`,
    ),
  ];
  return {
    needsAction:
      includeInferredSummary && deferredCriteria.length
        ? [
            ...needsAction,
            `- ${deferredCriteria.length} of ${criteriaCount} criteria have no proven failing test.`,
          ]
        : needsAction,
    emptyLine:
      "Nothing to check: the review left nothing unresolved, declined or deferred.",
    processFlags,
  };
}

/** Every "Check before merging" line, open ones first and then the process flags, without the summary line. */
export function checkBeforeMergingLines(review: ReviewFindingSet): string[] {
  const { needsAction, processFlags, emptyLine } = checkBeforeMergingParts(
    review,
    false,
  );
  const lines = [...needsAction, ...processFlags];
  return lines.length ? lines : [emptyLine];
}
