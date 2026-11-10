import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROMPT_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "prompts");
const PHASES = new Set(["readiness", "implementation", "correction", "review"]);

// Fill {{name}} placeholders in one pass. Values are inserted verbatim and are
// never rescanned, expanded, or interpreted, so issue text stays data.
export function fillTemplate(template, values) {
  return template.replace(/\{\{(\w+)\}\}/gu, (_match, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`Prompt template references unknown argument ${name}`);
    return values[name];
  });
}

export async function renderPhasePrompt(phase, task, context, checks) {
  if (!PHASES.has(phase)) throw new Error(`No prompt template for phase ${phase}`);
  const identity = context.inputIdentity ?? {};
  const coordinator = context.coordinatorIdentity ?? {};
  const args = {
    taskId: task.id,
    title: task.title ?? "Untitled",
    specRevision: task.input.specRevision,
    specContentDigest: identity.specContentDigest ?? "unrecorded",
    taskContentDigest: identity.taskContentDigest ?? "unrecorded",
    coordinatorCommit: coordinator.commit ?? "unrecorded",
    coordinatorDirty: coordinator.dirty ? `yes (${coordinator.dirtyDigest})` : "no",
    baseCommit: task.input.head,
    currentCommit: context.currentHead,
    request: task.request,
    discussion: [...(task.input.answers ?? []), ...(context.discussion ?? [])].map((answer) => `- ${typeof answer === "string" ? answer : JSON.stringify(answer)}`).join("\n") || "No further discussion recorded.",
    checks: (checks ?? []).map((check) => `- ${check}`).join("\n"),
    findings: (context.findings ?? []).map((finding) => `- ${finding}`).join("\n"),
  };
  const template = await readFile(join(PROMPT_DIRECTORY, `${phase}.md`), "utf8");
  return { phase, template, arguments: args, prompt: fillTemplate(template, args) };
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
    const payload = entry?.payload ?? entry;
    if (payload?.role !== "user" || !Array.isArray(payload.content)) continue;
    for (const part of payload.content) if (typeof part?.text === "string") texts.push(part.text);
  }
  return texts;
}

// Prefer the native provider session record (provider user input only) when it
// is attributable through the session id and contains the driver prompt;
// otherwise retain the template and verbatim arguments and say so.
export async function capturePromptEvidence({ rendered, sessionId, findSession }) {
  const fallback = (reason) => ({
    form: "template-and-arguments",
    template: rendered.template,
    arguments: rendered.arguments,
    nativeUnavailableReason: reason,
  });
  if (!sessionId) return fallback("no provider session id was returned for this attempt");
  let found;
  try {
    found = await findSession(sessionId);
  } catch (error) {
    return fallback(`native session lookup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!found?.path) return fallback(`native session ${sessionId} was not found`);
  let text;
  try {
    text = await readFile(found.path, "utf8");
  } catch (error) {
    return fallback(`native session record was unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!nativeUserInputs(text).includes(rendered.prompt)) {
    return fallback("native session record did not contain the driver prompt as user input");
  }
  return { form: "native-session", sessionId, sessionPath: found.path, userInputMatchesPrompt: true };
}

export function unavailablePromptEvidence(reason) {
  return { form: "unavailable", reason };
}
