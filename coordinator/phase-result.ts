// A phase result: the normalized outcome of one phase attempt, a closed kind per phase family (change, review, checks).
// It is distinct from the result block the model writes, which `result-shape.ts` checks and the runner returns. The
// engine normalizes what the runner returned (`normalizeResult`) into the unions below, so the flow reads tagged
// kinds. The baseline checks on the starting commit are not a phase result: they stay the runner's own result.
import {
  humanStopOf,
  resultShapeError,
  type HumanStopResult,
} from "./result-shape.ts";
import { isHumanStop } from "./reason-kind.ts";
import type { RunnerResult } from "./runner-result-validation.ts";
import { requireHead } from "./task-validation.ts";

/** The phases a run executes and normalizes a result for. */
export type PhaseName = "implementation" | "correction" | "review" | "checks";

/** The model's own account of an implementation or correction, as the engine keeps it. */
interface ChangeNarrative {
  summary?: string;
  choices?: string[];
  blocker?: string;
  diffSummary?: string;
}

/** A normalized implementation or correction result: a human stop, a committed change, or (an implementation that
 * needs PR text) a committed change whose PR text failed validation, which the run flow ends `invalid-pr-text`. */
export type ChangeResult = ChangeNarrative &
  (
    | (HumanStopResult & { head?: string })
    | { result: "implemented"; head: string; prTitle?: string; prBody?: string }
    | { result: "invalid-pr-text"; head: string; prTextError: string }
  );

/** What every review result may carry besides its kind. */
interface ReviewNarrative {
  summary?: string;
  details?: string;
  /** The commit the reviewer left, when it changed anything. */
  head?: string;
}

/** A normalized review result, one variant per branch of `normalizeReview`. The reviewed head is optional for
 * `reviewed`, `blocked` and a `question` without one; it is required for every other result, including a `question`
 * that carries one. */
export type ReviewResult = ReviewNarrative &
  (
    | {
        result: "reviewed";
        reviewedHead?: string;
        /** The pull request body the reviewer rewrote, or why it is invalid. */
        prBody?: string;
        prTextError?: string;
      }
    | { result: "blocked"; blocker: string; reviewedHead?: string }
    | { result: "question"; questions: string[]; reviewedHead?: undefined }
    | {
        result: "question";
        questions: string[];
        reviewedHead: string;
        findings?: string[];
      }
    | { result: "approved"; reviewedHead: string; findings?: string[] }
    | { result: "blocking"; reviewedHead: string; findings: string[] }
  );

/** A normalized checks result at a head under test. */
export interface ChecksResult {
  result: "passed" | "failed";
  findings?: string[];
  diagnostics?: string[];
}

/** The baseline checks on the starting commit: the runner's own result, not a phase result, because attribution reads
 * its setup failure. */
export type BaselineChecksResult = RunnerResult;

/** Every normalized phase result. */
export type PhaseResult = ChangeResult | ReviewResult | ChecksResult;

type KeysOfUnion<T> = T extends T ? keyof T : never;

/** `PhaseResult` as the callers that predate the closed unions read it: `result` is any string, and each variant also
 * lets a field it does not carry be read, as `undefined`. The three loose declarations alias it until the consumers switch on the variants. */
export type LoosePhaseResult = Loosen<PhaseResult, KeysOfUnion<PhaseResult>>;

type Loosen<V, K extends PropertyKey> = V extends V
  ? Omit<V, "result"> & { result: string } & {
      [P in Exclude<K, keyof V>]?: undefined;
    }
  : never;

// A normalized phase result that stopped for a human. `normalizeResult` parsed it with `humanStopOf`
// (`result-shape.ts`), so it carries that kind's fields.
export function stoppedForHuman<T extends { result: string }>(
  phaseResult: T
): phaseResult is T & HumanStopResult {
  return isHumanStop(phaseResult.result);
}

// The shared shape rules (result-shape.ts) run first; the runner already applies them to the model's block, so a
// rejection here is a runner bug and ends the run `failed`. The `result` values this accepts beyond the model's own.
const ENGINE_RESULTS: Record<string, string[]> = {
  review: ["reviewed", "approved", "blocking", "question", "blocked"],
  checks: ["passed", "failed"],
};

interface RawResult {
  result: string;
  [key: string]: unknown;
}

export function normalizeResult(
  phase: "implementation" | "correction",
  value: RawResult,
  options?: { requirePullRequest?: boolean }
): ChangeResult;
export function normalizeResult(
  phase: "review",
  value: RawResult
): ReviewResult;
export function normalizeResult(
  phase: "checks",
  value: RawResult
): ChecksResult;
export function normalizeResult(
  phase: string,
  value: RawResult,
  options?: { requirePullRequest?: boolean }
): PhaseResult;
export function normalizeResult(
  phase: string,
  value: RawResult,
  { requirePullRequest = false }: { requirePullRequest?: boolean } = {}
): PhaseResult {
  const shapeError = resultShapeError(phase, value, {
    allowedResults: ENGINE_RESULTS[phase],
  });
  if (shapeError) throw new Error(shapeError);
  if (phase === "implementation" || phase === "correction")
    return normalizeChange(phase, value, { requirePullRequest });
  if (phase === "checks") return normalizeChecks(value);
  return normalizeReview(phase, value);
}

function normalizeChecks(value: RawResult): ChecksResult {
  return {
    result: value.result as ChecksResult["result"],
    ...(value.findings
      ? {
          findings: requireStrings(value.findings, "check findings", {
            allowEmpty: true,
          }),
        }
      : {}),
    ...(Array.isArray(value.diagnostics)
      ? {
          diagnostics: requireStrings(value.diagnostics, "check diagnostics", {
            allowEmpty: true,
          }),
        }
      : {}),
  };
}

function normalizeChange(
  phase: "implementation" | "correction",
  value: RawResult,
  { requirePullRequest }: { requirePullRequest: boolean }
): ChangeResult {
  const narrative = {
    ...(typeof value.summary === "string" && value.summary
      ? { summary: value.summary }
      : {}),
    ...(Array.isArray(value.choices) && value.choices.length
      ? { choices: requireStrings(value.choices, `${phase} choices`) }
      : {}),
    ...(typeof value.blocker === "string" && value.blocker
      ? { blocker: value.blocker }
      : {}),
  };
  const stop = humanStopOf(phase, value);
  if (stop) {
    return {
      ...stop,
      // A question or blocker may follow edits; the head then records the edited commit.
      ...(value.head !== undefined
        ? { head: requireHead(value.head, `${phase} head`) }
        : {}),
      ...narrative,
      ...(typeof value.diffSummary === "string" && value.diffSummary
        ? { diffSummary: value.diffSummary }
        : {}),
    };
  }
  const head = requireHead(value.head, `${phase} head`);
  if (phase !== "implementation" || !requirePullRequest)
    return { result: "implemented", head, ...narrative };
  // Invalid PR text is the model's own mechanical error, not a decision: the run flow ends it `invalid-pr-text`.
  try {
    return {
      result: "implemented",
      head,
      ...requirePullRequestText(value),
      ...narrative,
    };
  } catch (error) {
    return {
      result: "invalid-pr-text",
      head,
      prTextError: error instanceof Error ? error.message : String(error),
      ...narrative,
    };
  }
}

function normalizeReview(phase: string, value: RawResult): ReviewResult {
  if (phase !== "review") throw new Error(`Unknown task phase: ${phase}`);
  if (
    value.result === "reviewed" ||
    value.result === "blocked" ||
    (value.result === "question" && value.reviewedHead === undefined)
  ) {
    const stop = humanStopOf(phase, value);
    return {
      result: value.result,
      ...(stop?.result === "blocked" ? { blocker: stop.blocker } : {}),
      ...(value.head !== undefined
        ? { head: requireHead(value.head, "review head") }
        : {}),
      ...(value.reviewedHead !== undefined
        ? { reviewedHead: requireHead(value.reviewedHead, "reviewed head") }
        : {}),
      ...(typeof value.summary === "string" && value.summary
        ? { summary: value.summary }
        : {}),
      ...(value.result === "reviewed" && value.prBody !== undefined
        ? optionalReviewBody(value)
        : {}),
      ...(typeof value.details === "string" ? { details: value.details } : {}),
      ...(value.result === "question"
        ? { questions: requireStrings(value.questions, "review questions") }
        : {}),
    } as ReviewResult;
  }
  const result = {
    reviewedHead: requireHead(value.reviewedHead, "reviewed head"),
    result: value.result,
    ...(typeof value.details === "string" ? { details: value.details } : {}),
    ...(typeof value.summary === "string" && value.summary
      ? { summary: value.summary }
      : {}),
    ...(value.findings
      ? {
          findings: requireStrings(value.findings, "review findings", {
            allowEmpty: true,
          }),
        }
      : {}),
    ...(value.result === "question"
      ? {
          questions: requireStrings(value.questions, "review questions"),
          ...(value.head !== undefined
            ? { head: requireHead(value.head, "review head") }
            : {}),
        }
      : {}),
  };
  if (value.result === "blocking" && !result.findings?.length) {
    throw new Error("Blocking review must include at least one finding");
  }
  return result as ReviewResult;
}

function requirePullRequestText(value: Record<string, unknown>) {
  for (const field of ["prTitle", "prBody"]) {
    if (typeof value[field] !== "string" || !value[field].trim())
      throw new Error(`Result requires a non-empty ${field}`);
  }
  if (/[\r\n]/u.test(value.prTitle as string))
    throw new Error("prTitle must be a single line");
  requirePullRequestBody(value.prBody);
  return { prTitle: value.prTitle as string, prBody: value.prBody as string };
}

function requirePullRequestBody(body: unknown) {
  if (typeof body !== "string" || !body.trim())
    throw new Error("Result requires a non-empty prBody");
  if (/<!--[ \t]*software-factory-/iu.test(body))
    throw new Error("prBody cannot contain coordinator-owned factory markers");
  if (
    /^[ \t]*(?:close|fix|resolve)(?:s|d)?[ \t]+(?:#[0-9]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+)(?:\s|$)/imu.test(
      body
    )
  )
    throw new Error("prBody cannot contain GitHub issue-closing directives");
  for (const heading of ["Summary", "Evidence", "Merge Danger"]) {
    if (!new RegExp(`^## ${heading}\\s*$`, "mu").test(body))
      throw new Error(`prBody must include the template heading: ${heading}`);
  }
  return body;
}

function optionalReviewBody(value: Record<string, unknown>) {
  try {
    return { prBody: requirePullRequestBody(value.prBody) };
  } catch (error) {
    return {
      prTextError: error instanceof Error ? error.message : String(error),
    };
  }
}

function requireStrings(
  values: unknown,
  name: string,
  { allowEmpty = false }: { allowEmpty?: boolean } = {}
) {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && values.length === 0) ||
    values.some((value) => typeof value !== "string" || value.length === 0)
  ) {
    throw new Error(
      `${name} must be ${allowEmpty ? "an array" : "a non-empty array"} of non-empty strings`
    );
  }
  return values as string[];
}
