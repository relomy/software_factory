// The review gate's one home: the `ReviewGate` type, the table that gives each field its kind and its default for a
// record saved before the field existed, the normaliser every reader of a saved gate goes through, and the status
// line's sentence. A new gate field is added to `GATE_FIELDS` and read from here; nothing hand-copies the list.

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

/** A saved gate with every field filled: `findings` and `fixed` stay `null` when the record never kept them. */
export type NormalisedReviewGate = Omit<ReviewGate, "findings" | "fixed"> & {
  findings: number | null;
  fixed: number | null;
};

type GateField = keyof ReviewGate;

type FieldSpec =
  | { kind: "count"; fallback: number | null }
  | { kind: "boolean" }
  | { kind: "testFileCheck"; fallback: TestFileCheck };

/** Each gate field's kind and the value a record saved before the field existed reads as. `held` has no fallback: a
 * saved gate whose `held` is not a boolean was never reviewed. */
export const GATE_FIELDS: Record<GateField, FieldSpec> = {
  findings: { kind: "count", fallback: null },
  fixed: { kind: "count", fallback: null },
  requiredUnresolved: { kind: "count", fallback: 0 },
  optionalDeclined: { kind: "count", fallback: 0 },
  inferredDeferred: { kind: "count", fallback: 0 },
  downgradedTested: { kind: "count", fallback: 0 },
  unnamedBarriers: { kind: "count", fallback: 0 },
  allInferred: { kind: "boolean" },
  testFileCheck: { kind: "testFileCheck", fallback: "unlisted" },
  held: { kind: "boolean" },
};

export const GATE_FIELD_NAMES = Object.keys(GATE_FIELDS) as GateField[];

const savedCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

function savedField(spec: FieldSpec, value: unknown) {
  switch (spec.kind) {
    case "count":
      return savedCount(value) ?? spec.fallback;
    case "boolean":
      return value === true;
    case "testFileCheck":
      return testFileCheckOf(value) ?? spec.fallback;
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
