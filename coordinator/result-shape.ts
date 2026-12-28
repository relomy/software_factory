// The shape of a phase's result that the phase prompts promise (`prompts/implementation.md`, `review.md`,
// `correction.md`), as one pure check. `question` asks for a human decision; `blocked` reports that the model could not
// proceed, with its `blocker`. The runner applies it to the model's block before it accepts
// the turn, so a wrong shape can be resumed with the message below; the engine applies it again to what the runner
// returned, where a rejection means a runner bug. Implementation PR text has additional engine rules.
import { architectureReviewError } from "./architecture-review-result.ts";
import { reviewFindingsError } from "./review-findings.ts";

export const MODEL_RESULTS = {
  exploration: ["complete", "inconclusive"],
  implementation: ["implemented", "question", "blocked"],
  correction: ["implemented", "question", "blocked"],
  review: ["reviewed", "question", "blocked"],
  // A merge conflict's resolution (`update-branch`): the model edits files, and an unsure model asks a person.
  conflict: ["resolved", "needs-human"],
} as const satisfies Record<string, readonly string[]>;

// The non-empty string members of a conflict phase's `needs-human` result: the file the model is unsure about and the
// choice it needs a person to make. `result-schema.ts` builds the provider schema from this list too.
export const CONFLICT_STOP_FIELDS = ["file", "question"] as const;

// The non-empty string fields of an exploration result, and of each of its experiments. `result-schema.ts` builds the
// provider schema from these same lists, so the schema and the check below cannot name different fields.
export const EXPLORATION_FIELDS = [
  "question",
  "reproduction",
  "findings",
  "competingExplanations",
  "solutions",
  "nextAction",
  "limitations",
  "conclusion",
  "baseline",
  "missingEvidence",
] as const;
// The verdict of an ordinary Explore: a judgement about the issue (not how the run ended; see GLOSSARY.md). It is
// advisory; a published `needs-decision`, `resolved` or `stale` one adds the `needs-decision` label (`activity.ts`).
// An architecture review gives none.
export const VERDICTS = [
  "easy-call",
  "needs-decision",
  "needs-info",
  "blocked",
  "resolved",
  "stale",
] as const;
// Saved results from before the split carry the retired `needs-a-human`. The shape check still accepts it so a saved
// run can be published and rendered as written; the model-facing schema lists `VERDICTS` only.
export const RETIRED_VERDICTS = ["needs-a-human"] as const;
const ACCEPTED_VERDICTS = [...VERDICTS, ...RETIRED_VERDICTS] as const;
export type Verdict = (typeof ACCEPTED_VERDICTS)[number];
export const MAX_KEY_POINTS = 5;
// A check Explore could not run, for the operator or a triage job to run (`checksNotRun`). The kinds are closed.
export const CHECK_KINDS = [
  "github-api",
  "other-repository",
  "host-command",
  "live-reproduction",
] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export const CHECK_TEXT_FIELDS = ["command", "settles", "question"] as const;
export const MAX_CHECKS = 10;
export const MAX_CHECK_TEXT = 2_000;
export const EXPERIMENT_FIELDS = [
  "name",
  "condition",
  "commands",
  "changes",
  "expected",
  "observed",
] as const;

// The lead of an ordinary Explore: its verdict, a one-line reason and at most MAX_KEY_POINTS findings or questions. An
// architecture review gives none, and `dropLeadFields` removes what it carried.
function leadSummaryError(value: Record<string, unknown>) {
  const { verdict, verdictReason, keyPoints } = value;
  if (!ACCEPTED_VERDICTS.includes(verdict as Verdict))
    return `exploration verdict must be one of ${VERDICTS.join(", ")}`;
  if (typeof verdictReason !== "string" || !verdictReason.trim())
    return "exploration requires non-empty verdictReason";
  if (
    !Array.isArray(keyPoints) ||
    keyPoints.length < 1 ||
    keyPoints.length > MAX_KEY_POINTS ||
    keyPoints.some((point) => typeof point !== "string" || !point.trim())
  )
    return `exploration keyPoints must be 1 to ${MAX_KEY_POINTS} non-empty strings`;
  return undefined;
}

// The optional checks list: at most MAX_CHECKS closed-kind entries, each with bounded non-empty text.
function checksNotRunError(value: Record<string, unknown>) {
  const { checksNotRun } = value;
  if (checksNotRun === undefined) return undefined;
  if (!Array.isArray(checksNotRun) || checksNotRun.length > MAX_CHECKS)
    return `exploration checksNotRun must be an array of at most ${MAX_CHECKS} checks`;
  for (const check of checksNotRun as Array<Record<string, unknown>>) {
    if (!CHECK_KINDS.includes(check?.kind as CheckKind))
      return `exploration check kind must be one of ${CHECK_KINDS.join(", ")}`;
    for (const key of CHECK_TEXT_FIELDS) {
      const text = check[key];
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > MAX_CHECK_TEXT
      )
        return `exploration check requires non-empty ${key} of at most ${MAX_CHECK_TEXT} characters`;
    }
  }
  return undefined;
}

/** Removes the lead members from the result of an architecture review, which gives no verdict. */
export function dropLeadFields(fields: Record<string, unknown>) {
  delete fields.verdict;
  delete fields.verdictReason;
  delete fields.keyPoints;
  delete fields.checksNotRun;
}

function modelResults(phase: string): readonly string[] | undefined {
  return Object.hasOwn(MODEL_RESULTS, phase)
    ? MODEL_RESULTS[phase as keyof typeof MODEL_RESULTS]
    : undefined;
}

// Any value a phase's result may hold: what `JSON.parse` returns, and what a runner might return instead.
export type ResultValue =
  | Record<string, unknown>
  | unknown[]
  | string
  | number
  | boolean
  | null
  | undefined;

// The error text for `value` as `phase`'s result, or undefined when it fits. `allowedResults` widens the `result`
// values for a caller that accepts more than the model is asked for, or that checks a phase the model does not run.
// `architectureReview` marks an exploration run of the architecture-review prompt, whose own members are then checked.
// `areasOptional` lets a deadline draft omit `areasExamined`; a final result never may.
export function resultShapeError(
  phase: string,
  value: ResultValue,
  {
    allowedResults = modelResults(phase),
    architectureReview = false,
    areasOptional = false,
  }: {
    allowedResults?: readonly unknown[];
    architectureReview?: boolean;
    areasOptional?: boolean;
  } = {},
) {
  if (!allowedResults) return `Unknown task phase: ${phase}`;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return `${phase} phase must return a structured object`;
  if (!allowedResults.includes(value.result))
    return `Unsupported ${phase} result: ${value.result}`;
  if (phase === "exploration") {
    for (const key of EXPLORATION_FIELDS) {
      if (typeof value[key] !== "string" || !value[key].trim())
        return `exploration requires non-empty ${key}`;
    }
    const leadError = architectureReview ? undefined : leadSummaryError(value);
    if (leadError) return leadError;
    const checksError = architectureReview
      ? undefined
      : checksNotRunError(value);
    if (checksError) return checksError;
    if (!Array.isArray(value.experiments))
      return "exploration requires an experiments array (empty when no modified conditions were tested)";
    for (const experiment of value.experiments as Array<
      Record<string, unknown>
    >) {
      for (const key of EXPERIMENT_FIELDS) {
        if (typeof experiment?.[key] !== "string" || !experiment[key].trim())
          return `exploration experiment requires non-empty ${key}`;
      }
      if (
        !Array.isArray(experiment.artifacts) ||
        experiment.artifacts.some(
          (path) => typeof path !== "string" || !path.trim(),
        )
      )
        return "exploration experiment requires an artifacts array of relative paths";
    }
    if (architectureReview) {
      const error = architectureReviewError(value, { areasOptional });
      if (error) return error;
    }
  }
  if (phase === "conflict" && value.result === "needs-human")
    for (const key of CONFLICT_STOP_FIELDS)
      if (typeof value[key] !== "string" || !value[key].trim())
        return `conflict needs-human result requires non-empty ${key}`;
  const humanStop = readHumanStop(phase, value);
  if (humanStop && "error" in humanStop) return humanStop.error;
  if (value.summary !== undefined && typeof value.summary !== "string")
    return `${phase} summary must be a string`;
  if (
    phase === "review" &&
    value.details !== undefined &&
    typeof value.details !== "string"
  )
    return "review details must be a string";
  if (phase === "review" && value.result === "reviewed") {
    const error = reviewFindingsError(value);
    if (error) return error;
  }
  if (value.blocker !== undefined && typeof value.blocker !== "string")
    return `${phase} blocker must be a string`;
  if (value.choices !== undefined && !Array.isArray(value.choices))
    return `${phase} choices must be an array`;
  return undefined;
}

/** A phase result that stopped for a human, parsed: a `question` with the questions that need a decision and any
 * blocker as context, or `blocked` with the blocker that stopped it. */
export type HumanStopResult =
  | { result: "question"; questions: string[]; blocker?: string }
  | { result: "blocked"; blocker: string };

// The human stop that `value` reports, or undefined for any other result. Throws the shape error for a malformed one,
// such as a blocked result that carries questions. The runner's phase outcome (`phase-outcome.ts`, on the model's
// output) and the engine's `normalizeResult` parse through here.
export function humanStopOf(
  phase: string,
  value: { result?: unknown; questions?: unknown; blocker?: unknown },
): HumanStopResult | undefined {
  const read = readHumanStop(phase, value);
  if (read && "error" in read) throw new Error(read.error);
  return read?.stop;
}

// The single guard for a human stop's fields. `resultShapeError` reports its error, so the runner resumes the model
// with it; `humanStopOf` throws it.
function readHumanStop(
  phase: string,
  value: { result?: unknown; questions?: unknown; blocker?: unknown },
): { stop: HumanStopResult } | { error: string } | undefined {
  const { questions, blocker } = value;
  if (value.result === "question") {
    const error = questionsError(phase, questions);
    if (error) return { error };
    return {
      stop: {
        result: "question",
        questions: questions as string[],
        ...(typeof blocker === "string" && blocker ? { blocker } : {}),
      },
    };
  }
  if (value.result !== "blocked") return undefined;
  if (blocker !== undefined && typeof blocker !== "string")
    return { error: `${phase} blocker must be a string` };
  if (blocker === undefined || !blocker.trim())
    return { error: `${phase} blocked result needs a non-empty "blocker"` };
  // `blocked` and `question` are exclusive: a model that needs a decision asks, with the blocker as context.
  if (questions !== undefined)
    return {
      error: `${phase} blocked result cannot carry "questions"; ask a question instead and give the blocker as context`,
    };
  return { stop: { result: "blocked", blocker } };
}

function questionsError(phase: string, questions: unknown) {
  if (questions === undefined)
    return `${phase} question result has no "questions" array`;
  if (!Array.isArray(questions))
    return `${phase} questions must be an array, not ${typeof questions}`;
  if (questions.length === 0)
    return `${phase} questions is an empty array; a question needs at least one question`;
  if (questions.some((item) => typeof item !== "string" || item.length === 0))
    return `${phase} questions must contain only non-empty strings`;
  return undefined;
}
