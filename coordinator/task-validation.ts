import { TASK_ID } from "./execution-run.ts";
import { resultShapeError } from "./result-shape.ts";
import { isHumanStop } from "./reason-kind.ts";

type JsonScalar = string | number | boolean | null;

/** A parsed task file: any JSON value until `validateTask` accepts it. */
export type TaskJson =
  | { id?: unknown; input?: JsonScalar | { head?: unknown } }
  | JsonScalar
  | undefined;

export function validateTask(
  task: TaskJson,
  { headOptional = false }: { headOptional?: boolean } = {}
) {
  if (!task || typeof task !== "object")
    throw new Error("Task must be a JSON object");
  if (typeof task.id !== "string" || !TASK_ID.test(task.id)) {
    throw new Error(
      "Task id must contain 1–64 lowercase letters, digits, or hyphens"
    );
  }
  if (!task.input || typeof task.input !== "object")
    throw new Error("Task input identity is required");
  if (!headOptional) requireHead(task.input.head, "input head");
}

export function requireHead(value: unknown, name: string) {
  if (
    typeof value !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  ) {
    throw new Error(
      `${name} must be a full 40- or 64-character lowercase Git object id`
    );
  }
  return value;
}

/** An implementation or correction that stopped for a human, parsed from its result: a `question` with the questions
 * that need a decision and any blocker as context, or `blocked` with the blocker that stopped it. */
export type HumanStopResult =
  | { result: "question"; questions: string[]; blocker?: string }
  | { result: "blocked"; blocker: string };

// The human stop that a shape-checked implementation or correction result reports, or undefined for any other result.
// `resultShapeError` has already required a question's questions and a blocked result's blocker, and refused a blocked
// result that carries questions; the runner (`phase-outcome.mjs`) and `normalizeResult` both parse through here.
export function humanStopOf(
  phase: string,
  value: { result?: unknown; questions?: unknown; blocker?: unknown }
): HumanStopResult | undefined {
  const blocker =
    typeof value.blocker === "string" && value.blocker
      ? value.blocker
      : undefined;
  if (value.result === "question")
    return {
      result: "question",
      questions: requireStrings(value.questions, `${phase} questions`),
      ...(blocker ? { blocker } : {}),
    };
  if (value.result !== "blocked") return undefined;
  if (!blocker)
    throw new Error(`${phase} blocked result needs a non-empty "blocker"`);
  return { result: "blocked", blocker };
}

// A normalized phase result that stopped for a human. `normalizeResult` parsed it with `humanStopOf`, so it carries
// that kind's fields.
export function stoppedForHuman<T extends { result: string }>(
  phaseResult: T
): phaseResult is T & HumanStopResult {
  return isHumanStop(phaseResult.result);
}

// The shared shape rules (result-shape.ts) run first; the runner already applies them to the model's block, so a
// rejection here is a runner bug and ends the run `failed`. The `result` values this accepts beyond the model's own.
const ENGINE_RESULTS: Record<string, string[]> = {
  review: ["reviewed", "approved", "blocking", "question"],
  checks: ["passed", "failed", "question"],
};

export function normalizeResult(
  phase: string,
  value: { result: string; [key: string]: unknown },
  { requirePullRequest = false }: { requirePullRequest?: boolean } = {}
) {
  const shapeError = resultShapeError(phase, value, {
    allowedResults: ENGINE_RESULTS[phase],
  });
  if (shapeError) throw new Error(shapeError);
  if (phase === "implementation" || phase === "correction") {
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
    let pullRequestText = {};
    if (phase === "implementation" && requirePullRequest) {
      try {
        pullRequestText = requirePullRequestText(value);
      } catch (error) {
        const blocker = error instanceof Error ? error.message : String(error);
        return {
          result: "question",
          head,
          questions: [blocker],
          blocker,
          ...narrative,
        };
      }
    }
    return {
      result: "implemented",
      head,
      ...pullRequestText,
      ...narrative,
    };
  }
  if (phase === "checks") {
    return {
      result: value.result,
      ...(value.findings
        ? {
            findings: requireStrings(value.findings, "check findings", {
              allowEmpty: true,
            }),
          }
        : {}),
      ...(Array.isArray(value.diagnostics)
        ? {
            diagnostics: requireStrings(
              value.diagnostics,
              "check diagnostics",
              { allowEmpty: true }
            ),
          }
        : {}),
      ...(value.result === "question"
        ? { questions: requireStrings(value.questions, "check questions") }
        : {}),
    };
  }
  if (
    phase === "review" &&
    (value.result === "reviewed" ||
      (value.result === "question" && value.reviewedHead === undefined))
  ) {
    return {
      result: value.result,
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
    };
  }
  if (phase === "review") {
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
    return result;
  }
  throw new Error(`Unknown task phase: ${phase}`);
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
