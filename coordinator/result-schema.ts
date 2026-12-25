// The result schema of each model phase, which the runner hands the provider so the final message cannot be a result
// the phase does not allow (Claude `--json-schema`, Codex `--output-schema`; see `sandcastle-runner/agent-turns.ts`).
// It is generated from the same lists `resultShapeError` checks (`result-shape.ts`: the results of each phase, the
// exploration fields) and the pull request text fields (`pull-request-text.ts`), so the two cannot drift;
// `result-schema.test.ts` fails when a schema-valid result does not pass the shape check.
//
// The shape follows what both providers accept. Neither takes a top-level `oneOf` or `anyOf`, so the per-result
// branches sit under one `report` member. Codex's strict mode wants every property listed as required and no extras,
// so a field a result may omit is nullable, and `unwrapReport` drops the nulls. A string the coordinator reads as
// non-empty after trimming is `pattern: "\\S"`; Codex enforces `pattern`, where a bare `minLength` let a lone space
// through (#865).
import {
  CANDIDATE_TEXT_FIELDS,
  OPTION_FIELDS,
  REVIEW_LIMITS,
} from "./architecture-review-result.ts";
import {
  CRITERION_BARRIERS,
  CRITERION_EVIDENCE,
  FINDING_AXES,
  FINDING_DISPOSITIONS,
  FINDING_SEVERITIES,
  MISTAKE_TYPES,
} from "./review-findings.ts";
import {
  AUDIT_COMMAND_RESULTS,
  AUDIT_DEFECT_STATUSES,
  CLAIM_VERDICTS,
  MAX_AUDIT_ROWS,
} from "./review-audit.ts";
import { PULL_REQUEST_SECTION_FIELDS } from "./pull-request-text.ts";
import {
  FIX_STATUSES,
  PR_REVIEW_FIX,
  PR_REVIEW_LIST,
  PR_REVIEW_SETTLE,
  SETTLE_STATUSES,
} from "./pr-review-result.ts";
import {
  CHECK_KINDS,
  CHECK_TEXT_FIELDS,
  EXPERIMENT_FIELDS,
  EXPLORATION_FIELDS,
  MAX_CHECKS,
  MAX_CHECK_TEXT,
  MAX_KEY_POINTS,
  CONFLICT_STOP_FIELDS,
  MODEL_RESULTS,
  VERDICTS,
  type ResultValue,
} from "./result-shape.ts";

export type ResultSchema = Record<string, unknown>;

/** The one member of an enforced turn's final object that holds the result. */
export const RESULT_ENVELOPE_KEY = "report";

const text: ResultSchema = { type: "string" };
// Non-empty after trimming, as `resultShapeError` and the pull request text rules read it.
const nonBlank: ResultSchema = { type: "string", pattern: "\\S" };
// Takes a schema with a single `type` name; an array `type` would nest.
const nullable = (schema: ResultSchema): ResultSchema => {
  if (typeof schema.type !== "string")
    throw new Error("nullable needs a schema with a single type name");
  // A JSON Schema enum is checked apart from the type, so an enum must list null for null to pass.
  return {
    ...schema,
    type: [schema.type, "null"],
    ...(Array.isArray(schema.enum)
      ? { enum: [...(schema.enum as unknown[]), null] }
      : {}),
  };
};
const textList: ResultSchema = { type: "array", items: text };
const questions: ResultSchema = {
  type: "array",
  minItems: 1,
  items: { type: "string", minLength: 1 },
};

// An object that is one `result` of a phase, with `fields` beside it. Every property is required: a result leaves a
// field out by giving null for a nullable one.
function branch(
  results: readonly string[],
  fields: Record<string, ResultSchema>,
): ResultSchema {
  return {
    type: "object",
    properties: { result: { type: "string", enum: [...results] }, ...fields },
    required: ["result", ...Object.keys(fields)],
    additionalProperties: false,
  };
}

const fieldsOf = (names: readonly string[], schema: ResultSchema) =>
  Object.fromEntries(names.map((name) => [name, schema]));

// An object of exactly these members, all required.
const closed = (properties: Record<string, ResultSchema>): ResultSchema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const bounded = (maxLength: number): ResultSchema => ({
  ...nonBlank,
  maxLength,
});
const boundedFields = <Name extends keyof typeof REVIEW_LIMITS>(
  names: readonly Name[],
) =>
  Object.fromEntries(names.map((name) => [name, bounded(REVIEW_LIMITS[name])]));

// The lead of an ordinary Explore, null in an architecture review (the shape check requires each, or null, by run).
const leadMembers: Record<string, ResultSchema> = {
  verdict: nullable({ type: "string", enum: [...VERDICTS] }),
  verdictReason: nullable(nonBlank),
  keyPoints: nullable({
    type: "array",
    minItems: 1,
    maxItems: MAX_KEY_POINTS,
    items: nonBlank,
  }),
  checksNotRun: nullable({
    type: "array",
    maxItems: MAX_CHECKS,
    items: closed({
      kind: { type: "string", enum: [...CHECK_KINDS] },
      ...Object.fromEntries(
        CHECK_TEXT_FIELDS.map((name) => [
          name,
          { ...nonBlank, maxLength: MAX_CHECK_TEXT },
        ]),
      ),
    }),
  }),
};

// An architecture review's members (`architecture-review-result.ts`), null in any other exploration. The schema is the
// phase's, not the run's, so requiring `areasExamined` of a review is left to the shape check.
const reviewMembers: Record<string, ResultSchema> = {
  candidates: nullable({
    type: "array",
    maxItems: REVIEW_LIMITS.candidates,
    items: closed({
      ...boundedFields(CANDIDATE_TEXT_FIELDS),
      options: {
        type: "array",
        minItems: REVIEW_LIMITS.minOptions,
        maxItems: REVIEW_LIMITS.maxOptions,
        items: closed(boundedFields(OPTION_FIELDS)),
      },
    }),
  }),
  areasExamined: nullable({
    type: "array",
    minItems: 1,
    maxItems: REVIEW_LIMITS.areas,
    items: bounded(REVIEW_LIMITS.area),
  }),
};

const enumOf = (values: readonly string[]): ResultSchema => ({
  type: "string",
  enum: [...values],
});

// A review's findings and acceptance-criterion evidence (`review-findings.ts`). The cross-field rules (a required finding
// is never declined, a reason where one is owed) are the shape check's.
const reviewFindings: ResultSchema = {
  type: "array",
  items: closed({
    axis: enumOf(FINDING_AXES),
    title: nonBlank,
    path: nonBlank,
    line: nullable({ type: "integer" }),
    body: nonBlank,
    severity: enumOf(FINDING_SEVERITIES),
    disposition: enumOf(FINDING_DISPOSITIONS),
    reason: nullable(text),
    mistakeType: nullable(enumOf(MISTAKE_TYPES)),
  }),
};
// Where the review's screenshots show the changed state (`publication/review-screenshots-block.ts`): the coordinator copies
// it into the caption of the pull request body's Review screenshots block and nowhere else.
const screenshotEvidence: ResultSchema = nullable(
  closed({
    rung: enumOf(["fixture-route", "isolated-render", "stated-gap"]),
    reason: nullable(text),
  }),
);
const reviewCriteria: ResultSchema = {
  type: "array",
  items: closed({
    criterion: nonBlank,
    evidence: enumOf(CRITERION_EVIDENCE),
    location: text,
    reason: nullable(text),
    redRun: nullable(
      closed({
        command: nonBlank,
        exitCode: { type: "integer" },
        reverted: nonBlank,
      }),
    ),
    barrier: nullable(enumOf(CRITERION_BARRIERS)),
    command: nullable(text),
  }),
};

// A review's audit (`review-audit.ts`). Every list is required and may be empty; the row bounds are the schema's too.
const auditList = (fields: Record<string, ResultSchema>, limited: boolean) => ({
  type: "array",
  ...(limited ? { maxItems: MAX_AUDIT_ROWS } : {}),
  items: closed(fields),
});
const reviewAudit: ResultSchema = closed({
  commandsRun: auditList(
    {
      command: nonBlank,
      result: enumOf(AUDIT_COMMAND_RESULTS),
      output: text,
    },
    true,
  ),
  red: auditList({ testFile: nonBlank, command: nonBlank, output: text }, true),
  claims: auditList(
    { claim: nonBlank, verdict: enumOf(CLAIM_VERDICTS), evidence: text },
    true,
  ),
  risks: auditList({ risk: nonBlank, probe: text, outcome: text }, true),
  defects: auditList(
    {
      defect: nonBlank,
      status: enumOf(AUDIT_DEFECT_STATUSES),
      detail: nonBlank,
    },
    false,
  ),
  couldNotRun: auditList({ command: nonBlank, error: nonBlank }, false),
});

// `question` and `blocked` are the same in every phase, besides the narrative a phase lets them carry.
function humanStops(narrative: Record<string, ResultSchema>) {
  return [
    branch(["question"], { questions, blocker: nullable(text), ...narrative }),
    branch(["blocked"], { blocker: nonBlank, ...narrative }),
  ];
}

const BRANCHES: Record<keyof typeof MODEL_RESULTS, ResultSchema[]> = {
  implementation: [
    branch(["implemented"], {
      summary: text,
      choices: nullable(textList),
      prTitle: nonBlank,
      ...fieldsOf(PULL_REQUEST_SECTION_FIELDS, nonBlank),
    }),
    ...humanStops({}),
  ],
  correction: [
    branch(["implemented"], { summary: text, choices: nullable(textList) }),
    ...humanStops({}),
  ],
  review: [
    branch(["reviewed"], {
      summary: text,
      details: text,
      findings: reviewFindings,
      criteria: reviewCriteria,
      screenshotEvidence,
      audit: reviewAudit,
      testFilesRead: nullable(textList),
      ...fieldsOf(PULL_REQUEST_SECTION_FIELDS, nullable(text)),
    }),
    ...humanStops({ summary: nullable(text), details: nullable(text) }),
  ],
  conflict: [
    branch(["resolved"], { summary: text }),
    branch(["needs-human"], fieldsOf(CONFLICT_STOP_FIELDS, nonBlank)),
  ],
  exploration: [
    branch(MODEL_RESULTS.exploration, {
      ...fieldsOf(EXPLORATION_FIELDS, nonBlank),
      experiments: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ...fieldsOf(EXPERIMENT_FIELDS, nonBlank),
            artifacts: { type: "array", items: nonBlank },
          },
          required: [...EXPERIMENT_FIELDS, "artifacts"],
          additionalProperties: false,
        },
      },
      ...leadMembers,
      ...reviewMembers,
    }),
  ],
};

// The object an enforced turn ends in: the result branches under the one `report` member.
const envelope = (branches: ResultSchema[]): ResultSchema => ({
  type: "object",
  properties: { [RESULT_ENVELOPE_KEY]: { anyOf: branches } },
  required: [RESULT_ENVELOPE_KEY],
  additionalProperties: false,
});

// The turns of a pull request review after its prose (ADR 0019), each held to its own schema while the session resumes
// (`sandbox.run` with `resumeSession`). The shape checks in `pr-review-result.ts` stay: they also read a `<factory-result>`
// block, and own the rules a schema cannot state (a confirmed outcome's severity, an unresolved one's reason).
const REVIEW_TURN_BRANCHES: Record<string, ResultSchema[]> = {
  [PR_REVIEW_LIST]: [
    branch(["reviewed"], {
      findings: {
        type: "array",
        items: closed({
          axis: enumOf(FINDING_AXES),
          title: nonBlank,
          path: nonBlank,
          line: nullable({ type: "integer" }),
          body: nonBlank,
          severity: enumOf(FINDING_SEVERITIES),
          confirmed: { type: "boolean" },
          mistakeType: nullable(enumOf(MISTAKE_TYPES)),
        }),
      },
      screenshotEvidence,
    }),
    branch(["blocked"], { blocker: nonBlank }),
  ],
  [PR_REVIEW_SETTLE]: [
    branch(["settled"], {
      outcomes: {
        type: "array",
        items: closed({
          number: { type: "integer" },
          status: enumOf(SETTLE_STATUSES),
          severity: nullable(enumOf(FINDING_SEVERITIES)),
          reason: nonBlank,
        }),
      },
    }),
  ],
  [PR_REVIEW_FIX]: [
    branch(["fixed"], {
      outcomes: {
        type: "array",
        items: closed({
          number: { type: "integer" },
          status: enumOf(FIX_STATUSES),
          reason: nullable(text),
          commit: nullable(text),
        }),
      },
    }),
  ],
};

/** The schema of a pull request review's list, settle or fix reply (`PR_REVIEW_LIST`, `PR_REVIEW_SETTLE`,
 * `PR_REVIEW_FIX`), in the same `report` envelope as a phase's. */
export function prReviewTurnSchema(turn: string): ResultSchema {
  const branches = REVIEW_TURN_BRANCHES[turn];
  if (!branches) throw new Error(`No result schema for the turn ${turn}`);
  return envelope(branches);
}

/** The members each exploration variant sends as null: an ordinary Explore sends the review's, an architecture review
 * the lead's. Read from the schema's own member tables, so a prompt cannot drift from them. */
export const EXPLORATION_NULL_MEMBERS = {
  ordinary: Object.keys(reviewMembers),
  review: Object.keys(leadMembers),
};

/** The schema of `phase`'s result, or undefined for a phase the model does not run. */
export function phaseResultSchema(phase: string): ResultSchema | undefined {
  if (!Object.hasOwn(BRANCHES, phase)) return undefined;
  return envelope(BRANCHES[phase as keyof typeof BRANCHES]);
}

/** The result an enforced turn's final object holds: its `report` member, without the members the provider filled
 * with null, or the reason it holds none. */
export function unwrapReport(
  value: unknown,
): { result: ResultValue } | { error: string } {
  const report =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)[RESULT_ENVELOPE_KEY]
      : undefined;
  if (!report || typeof report !== "object" || Array.isArray(report))
    return {
      error: `The result must be an object in the "${RESULT_ENVELOPE_KEY}" member`,
    };
  return {
    result: Object.fromEntries(
      Object.entries(report).filter(([, member]) => member !== null),
    ),
  };
}
