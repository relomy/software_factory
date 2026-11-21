import assert from "node:assert/strict";
import test from "node:test";
import { codexActions } from "./codex-actions.mjs";

const start = "2026-11-20T12:00:00.000Z";
const end = "2026-11-20T12:00:01.000Z";
const call = {
  type: "custom_tool_call",
  name: "exec",
  call_id: "private-call-id",
  input: 'await tools.exec_command({cmd:"sh ./acceptance-check.sh"})',
};
const completed = {
  type: "item_completed",
  item: {
    type: "CommandExecution",
    source: "unified_exec_startup",
    command: ["/bin/zsh", "-lc", "sh ./acceptance-check.sh"],
    status: "completed",
    exit_code: 0,
    aggregated_output: "private-marker",
  },
};
const output = {
  type: "custom_tool_call_output",
  call_id: call.call_id,
  output: [{ type: "input_text", text: "private-marker" }],
};
const record = (payload, ms, type = "response_item") => ({
  timestamp: new Date(Date.parse(start) + ms).toISOString(),
  type,
  payload,
});

test("a matched Codex command exports its reviewed name and observed result interval", () => {
  assert.deepEqual(
    codexActions(
      [record(call, 5), record(completed, 10, "event_msg"), record(output, 15)],
      { start, end }
    ),
    [
      {
        sequence: 1,
        action: "acceptance-check",
        outcome: "completed",
        exitCode: 0,
        start: record(call, 5).timestamp,
        end: record(output, 15).timestamp,
        timing: "call-to-result",
      },
    ]
  );
});

test("ambiguous completion never supplies command identity or exit code", () => {
  const actions = codexActions(
    [
      record(call, 5),
      record(completed, 10, "event_msg"),
      record(completed, 11, "event_msg"),
      record(output, 15),
    ],
    { start, end }
  );
  assert.equal(actions[0].action, "unknown");
  assert.equal(actions[0].outcome, "unknown");
  assert.equal(actions[0].exitCode, undefined);
  assert.equal(actions[0].timing, "call-to-result");
});

test("a continuation window excludes prior calls and leaves missing results unknown", () => {
  const actions = codexActions(
    [record(call, -10), record(output, 1), record(call, 5)],
    { start, end }
  );
  assert.equal(actions.length, 1);
  assert.equal(actions[0].sequence, 1);
  assert.equal(actions[0].outcome, "unknown");
  assert.equal(actions[0].timing, "unknown");
  assert.equal(actions[0].end, actions[0].start);
});
