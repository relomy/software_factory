// The final message of a model turn, read from each provider's stream.
import assert from "node:assert/strict";
import test from "node:test";
import { claudeCode, codex } from "@ai-hero/sandcastle";
import { finalMessageRecorder } from "./final-message.ts";

const assistant = (text: string) =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
  });
const claudeResult = (result: string) =>
  JSON.stringify({ type: "result", result });
const codexMessage = (text: string) =>
  JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text },
  });

function feed(agent: ReturnType<typeof claudeCode>, lines: string[]) {
  const recorder = finalMessageRecorder();
  const recorded = recorder.record(true, agent);
  for (const line of lines) recorded.parseStreamLine(line);
  return recorder.of("fallback");
}

test("Claude: the result event is the final message, whatever was sent before", () => {
  assert.equal(
    feed(claudeCode("m"), [
      assistant("working"),
      assistant("the review"),
      claudeResult("the review"),
    ]),
    "the review",
  );
});

test("Claude: working messages and an empty result leave no final message", () => {
  assert.equal(
    feed(claudeCode("m"), [assistant("working"), claudeResult("")]),
    "",
  );
});

test("Codex: the last agent message is the final message", () => {
  assert.equal(
    feed(codex("m") as never, [codexMessage("working"), codexMessage("done")]),
    "done",
  );
});

test("Codex: an error event after the last agent message does not replace it", () => {
  assert.equal(
    feed(codex("m") as never, [
      codexMessage("working"),
      codexMessage("the review"),
      JSON.stringify({ type: "error", message: "Reconnecting... 2/5" }),
    ]),
    "the review",
  );
});

test("a stream that parsed nothing falls back to the turn's output", () => {
  assert.equal(feed(claudeCode("m"), ["not json"]), "fallback");
});
