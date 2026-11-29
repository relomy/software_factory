import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROMPT_DIRECTORY = join(
  dirname(fileURLToPath(import.meta.url)),
  "prompts"
);
// The one place that defines what the Close step means for the factory. Change it here if the operator
// decides otherwise (maps Sandcastle's {{CLOSE_TASK_COMMAND}}).
export const CLOSE_STEP =
  "record your summary in the <factory-result> block; the coordinator posts the issue report and closes via PR merge. Do not close or comment on the issue yourself.";
const PHASES = new Set([
  "implementation",
  "correction",
  "review",
  "exploration",
]);

// Phase prompts are Sandcastle native prompt files. The runner hands `promptFile` and `promptArgs`
// to Sandcastle, which substitutes {{name}} once and never expands or executes argument text
// (validated model-free in native-templating.test.mjs). Only arguments the template references are passed.
export async function buildPhasePrompt(phase, task, context, checks) {
  if (!PHASES.has(phase))
    throw new Error(`No prompt template for phase ${phase}`);
  const available = {
    taskId: task.id,
    draftDirectory: context.draftDirectory ?? "",
    evidenceDirectory: context.evidenceDirectory ?? "",
    title: task.title ?? "Untitled",
    issueDetails: JSON.stringify(task.input.issue ?? {}),
    linkedContext: JSON.stringify(task.input.linkedContext ?? {}),
    // A PR-head review compares against the merge-base with the PR's target branch (`reviewBase`); the
    // starting commit there is the PR head itself, which would make every range empty.
    baseCommit:
      (phase === "review" ? context.reviewBase : undefined) ??
      context.startingCommit ??
      task.input.head,
    currentCommit: context.currentHead,
    request: task.request,
    discussion:
      [...(task.input.comments ?? []), ...(context.discussion ?? [])]
        .map(
          (answer) =>
            `- ${typeof answer === "string" ? answer : JSON.stringify(answer)}`
        )
        .join("\n") || "No further discussion recorded.",
    checks: (checks ?? []).map((check) => `- ${check}`).join("\n"),
    closeStep: CLOSE_STEP,
    findings: (context.findings ?? [])
      .map((finding) => `- ${finding}`)
      .join("\n"),
    prTemplate: ["implementation", "review"].includes(phase)
      ? await readFile(join(PROMPT_DIRECTORY, "pr-template.md"), "utf8")
      : undefined,
    currentPrTitle: context.pullRequest?.title ?? "",
    currentPrBody: context.pullRequest?.body ?? "",
    // Empty unless the runner opted this review into browser validation (browser-review-runner.ts).
    browserValidation: context.browserValidation ?? "",
  };
  const promptFile = join(PROMPT_DIRECTORY, `${phase}.md`);
  const template = await readFile(promptFile, "utf8");
  const referenced = new Set(
    [...template.matchAll(/\{\{\s*(\w+)\s*\}\}/gu)].map((match) => match[1])
  );
  const args = {};
  for (const key of referenced) {
    if (!Object.hasOwn(available, key))
      throw new Error(`Prompt template references unknown argument ${key}`);
    args[key] = available[key];
  }
  return { phase, promptFile, template, arguments: args };
}

function nativeUserInputs(jsonl) {
  const texts = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry?.message ?? entry?.payload ?? entry;
    if (payload?.role !== "user") continue;
    if (typeof payload.content === "string") {
      texts.push(payload.content);
      continue;
    }
    if (!Array.isArray(payload.content)) continue;
    for (const part of payload.content)
      if (typeof part?.text === "string") texts.push(part.text);
  }
  return texts;
}

// Prefer the native provider session record when it is attributable through the session id and its user
// input contains the verbatim request; otherwise retain the template and verbatim arguments and say so.
export async function capturePromptEvidence({ built, sessionId, findSession }) {
  const fallback = (reason) => ({
    form: "template-and-arguments",
    template: built.template,
    arguments: built.arguments,
    nativeUnavailableReason: reason,
  });
  if (!sessionId)
    return fallback("no provider session id was returned for this attempt");
  let found;
  try {
    found = await findSession(sessionId);
  } catch (error) {
    return fallback(
      `native session lookup failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!found?.path)
    return fallback(`native session ${sessionId} was not found`);
  let text;
  try {
    text = await readFile(found.path, "utf8");
  } catch (error) {
    return fallback(
      `native session record was unreadable: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const request = built.arguments.request;
  if (
    typeof request !== "string" ||
    !nativeUserInputs(text).some((input) => input.includes(request))
  ) {
    return fallback(
      "native session record did not contain the task request as user input"
    );
  }
  return {
    form: "native-session",
    sessionId,
    sessionPath: found.path,
    userInputIncludesRequest: true,
  };
}

export function unavailablePromptEvidence(reason) {
  return { form: "unavailable", reason };
}
