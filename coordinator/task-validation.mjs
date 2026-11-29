import { TASK_ID } from "./execution-run.mjs";
import { resultShapeError } from "./result-shape.mjs";

export function validateTask(task, { headOptional = false } = {}) {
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

export function requireHead(value, name) {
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

// The shared shape rules (result-shape.mjs) run first; the runner already applies them to the model's block, so a
// rejection here is a runner bug and ends the run `failed`. The `result` values this accepts beyond the model's own.
const ENGINE_RESULTS = {
  review: ["reviewed", "approved", "blocking", "question"],
  checks: ["passed", "failed", "question"],
};

export function normalizeResult(
  phase,
  value,
  { requirePullRequest = false } = {}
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
    if (value.result === "question") {
      return {
        result: "question",
        questions: requireStrings(value.questions, `${phase} questions`),
        // A question may follow edits; the head then records the edited commit.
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

function requirePullRequestText(value) {
  for (const field of ["prTitle", "prBody"]) {
    if (typeof value[field] !== "string" || !value[field].trim())
      throw new Error(`Result requires a non-empty ${field}`);
  }
  if (/[\r\n]/u.test(value.prTitle))
    throw new Error("prTitle must be a single line");
  requirePullRequestBody(value.prBody);
  return { prTitle: value.prTitle, prBody: value.prBody };
}

function requirePullRequestBody(body) {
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

function optionalReviewBody(value) {
  try {
    return { prBody: requirePullRequestBody(value.prBody) };
  } catch (error) {
    return {
      prTextError: error instanceof Error ? error.message : String(error),
    };
  }
}

function requireStrings(values, name, { allowEmpty = false } = {}) {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && values.length === 0) ||
    values.some((value) => typeof value !== "string" || value.length === 0)
  ) {
    throw new Error(
      `${name} must be ${allowEmpty ? "an array" : "a non-empty array"} of non-empty strings`
    );
  }
  return values;
}
