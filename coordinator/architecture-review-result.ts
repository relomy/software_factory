// The two members an architecture review adds to an exploration result: its proposed `candidates` and `areasExamined`.
// The shape check (`result-shape.ts`) and the provider schema (`result-schema.ts`) read the same limits here. They
// count only on an architecture-review run; an ordinary run drops them.

/** Counts of list items, and of characters (Unicode code points, as JSON Schema counts) in a string. */
export const REVIEW_LIMITS = {
  candidates: 2,
  minOptions: 2,
  maxOptions: 3,
  title: 200,
  problemAndEvidence: 8000,
  option: 2000,
  tradeOffs: 2000,
  openQuestions: 4000,
  areas: 30,
  area: 500,
} as const;

export interface ArchitectureCandidate {
  title: string;
  problemAndEvidence: string;
  options: { option: string; tradeOffs: string }[];
  openQuestions: string;
}

export interface ArchitectureReviewFields {
  candidates?: ArchitectureCandidate[];
  areasExamined?: string[];
}

// The members of a candidate and of an option, in the order the report shows them.
export const CANDIDATE_TEXT_FIELDS = [
  "title",
  "problemAndEvidence",
  "openQuestions",
] as const;
export const OPTION_FIELDS = ["option", "tradeOffs"] as const;

function textError(name: string, value: unknown, limit: number) {
  return typeof value === "string" &&
    value.trim() &&
    Array.from(value).length <= limit
    ? undefined
    : `exploration ${name} must be a non-empty string of at most ${limit} characters`;
}

// The first member `value` carries beside `names`, so a candidate cannot bring a verdict of its own.
function extraMember(value: Record<string, unknown>, names: readonly string[]) {
  return Object.keys(value).find((name) => !names.includes(name));
}

function optionError(value: unknown) {
  const option = (value ?? {}) as Record<string, unknown>;
  for (const name of OPTION_FIELDS) {
    const error = textError(
      `candidate ${name}`,
      option[name],
      REVIEW_LIMITS[name],
    );
    if (error) return error;
  }
  const extra = extraMember(option, OPTION_FIELDS);
  return extra && `exploration candidate option cannot carry "${extra}"`;
}

function candidateError(value: unknown) {
  const candidate = (value ?? {}) as Record<string, unknown>;
  for (const name of CANDIDATE_TEXT_FIELDS) {
    const error = textError(
      `candidate ${name}`,
      candidate[name],
      REVIEW_LIMITS[name],
    );
    if (error) return error;
  }
  const { options } = candidate;
  if (
    !Array.isArray(options) ||
    options.length < REVIEW_LIMITS.minOptions ||
    options.length > REVIEW_LIMITS.maxOptions
  )
    return "exploration candidate needs two or three options";
  const extra = extraMember(candidate, [...CANDIDATE_TEXT_FIELDS, "options"]);
  if (extra) return `exploration candidate cannot carry "${extra}"`;
  return options.map(optionError).find(Boolean);
}

/**
 * The error in an architecture review's members of an exploration result, or undefined when they fit. A deadline draft
 * (`areasOptional`) may still lack `areasExamined`, which only a final result must carry; what it has must fit.
 */
export function architectureReviewError(
  {
    candidates,
    areasExamined,
  }: {
    candidates?: unknown;
    areasExamined?: unknown;
  },
  { areasOptional = false }: { areasOptional?: boolean } = {},
) {
  if (candidates !== undefined) {
    if (!Array.isArray(candidates))
      return "exploration candidates must be an array";
    if (candidates.length > REVIEW_LIMITS.candidates)
      return `exploration allows at most ${REVIEW_LIMITS.candidates} candidates`;
    const error = candidates.map(candidateError).find(Boolean);
    if (error) return error;
  }
  if (areasOptional && areasExamined === undefined) return undefined;
  if (!Array.isArray(areasExamined) || areasExamined.length === 0)
    return "exploration architecture review requires a non-empty areasExamined list";
  if (areasExamined.length > REVIEW_LIMITS.areas)
    return `exploration allows at most ${REVIEW_LIMITS.areas} areas in areasExamined`;
  return areasExamined
    .map((area) => textError("area", area, REVIEW_LIMITS.area))
    .find(Boolean);
}

/** Removes the review members from the result of a run that was not an architecture review: they are ignored. */
export function dropReviewFields(fields: ArchitectureReviewFields) {
  delete fields.candidates;
  delete fields.areasExamined;
}
