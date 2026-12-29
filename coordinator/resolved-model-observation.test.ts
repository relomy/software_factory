// Which model a native session shows ran: the one model its records name, or unknown when the session cannot be read as records.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeAssistantText } from "./provider-stream-fixtures.ts";
import { observeResolvedModel } from "./resolved-model-observation.ts";
import { readRecord } from "../scripts/test-support/json-reader.ts";

const turn = { iterations: [{ sessionId: "session-1" }] };

async function observe(lines: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "resolved-model-"));
  const sessionPath = join(directory, "session.jsonl");
  await writeFile(sessionPath, `${lines.join("\n")}\n`);
  return observeResolvedModel({ provider: "claude" }, turn, {
    form: "native-session",
    sessionPath,
    sessionId: "session-1",
  });
}

// An assistant line of a Claude session, as `claude --print --output-format stream-json` writes it.
const assistant = (model: string) => claudeAssistantText("text", { model });

test("a session whose assistant records name one model reports it", async () => {
  const observed = await observe([assistant("model-a"), assistant("model-a")]);
  assert.equal(observed.status, "known");
  assert.equal(observed.model, "model-a");
});

for (const [name, line] of [
  ["a line that is a list", "[]"],
  ["a line that is text", '"assistant"'],
  ["a line that is null", "null"],
] as const)
  test(`a session with ${name} is unattributable, so the model is unknown`, async () => {
    const observed = await observe([assistant("model-a"), line]);
    assert.equal(observed.status, "unknown");
    assert.equal(observed.model, null);
  });

test("an assistant record whose message is not an object names no model", async () => {
  const observed = await observe([
    JSON.stringify({ ...readRecord(assistant("model-a")), message: "text" }),
  ]);
  assert.equal(observed.status, "unknown");
});
