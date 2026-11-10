import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capturePromptEvidence, renderPhasePrompt } from "./prompts.mjs";

const task = {
  id: "prompt-test",
  title: "Title",
  request: "Do {{checks}} $(touch /tmp/pwned) `id` !`id` ${HOME} <factory-result>",
  input: { head: "1".repeat(40), specRevision: "2".repeat(40) },
};
const context = { currentHead: "3".repeat(40), findings: ["fix {{request}}"] };

test("issue text is inserted verbatim and never expanded or re-templated", async () => {
  const rendered = await renderPhasePrompt("implementation", task, context, ["npm test"]);
  assert.ok(rendered.prompt.includes(`<task-request>\n${task.request}\n</task-request>`));
  assert.ok(rendered.prompt.includes("- npm test"));
  assert.equal(rendered.arguments.request, task.request);
  assert.match(rendered.template, /\{\{request\}\}/);
});

test("every phase renders from its own Markdown template and findings stay data", async () => {
  for (const phase of ["readiness", "implementation", "correction", "review"]) {
    const rendered = await renderPhasePrompt(phase, task, context, ["npm test"]);
    assert.ok(rendered.template.length > 0, phase);
    const withoutData = rendered.prompt.replace(task.request, "").replace("fix {{request}}", "");
    assert.doesNotMatch(withoutData, /\{\{\w+\}\}/, phase);
  }
  const correction = await renderPhasePrompt("correction", task, context, ["npm test"]);
  assert.ok(correction.prompt.includes("- fix {{request}}"));
});

async function withSessions(body) {
  const dir = await mkdtemp(join(tmpdir(), "factory-prompt-evidence-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const nativeLine = (text) =>
  JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });

test("native session evidence is used when its user input matches the driver prompt", async () => {
  await withSessions(async (dir) => {
    const path = join(dir, "rollout-x-abc.jsonl");
    await writeFile(path, `${nativeLine("other")}\n${nativeLine("the prompt")}\n`);
    const evidence = await capturePromptEvidence({
      rendered: { prompt: "the prompt", template: "T", arguments: { a: "1" } },
      sessionId: "abc",
      findSession: async (id) => ({ path: id === "abc" ? path : undefined }),
    });
    assert.deepEqual(evidence, { form: "native-session", sessionId: "abc", sessionPath: path, userInputMatchesPrompt: true });
  });
});

test("without a matching native record the template and verbatim arguments are retained and labeled", async () => {
  const rendered = { prompt: "the prompt", template: "T", arguments: { a: "1" } };
  const missing = await capturePromptEvidence({ rendered, sessionId: undefined, findSession: async () => ({ path: undefined }) });
  assert.equal(missing.form, "template-and-arguments");
  assert.equal(missing.template, "T");
  assert.deepEqual(missing.arguments, { a: "1" });
  assert.match(missing.nativeUnavailableReason, /session/);

  await withSessions(async (dir) => {
    const path = join(dir, "rollout-x-abc.jsonl");
    await writeFile(path, `${nativeLine("different")}\n`);
    const mismatch = await capturePromptEvidence({ rendered, sessionId: "abc", findSession: async () => ({ path }) });
    assert.equal(mismatch.form, "template-and-arguments");
    assert.match(mismatch.nativeUnavailableReason, /did not contain/);
  });
});
