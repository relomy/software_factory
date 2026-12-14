import assert from "node:assert/strict";
import test from "node:test";
import { codexActions } from "./codex-actions.ts";
import {
  call,
  completed,
  end,
  exchange,
  output,
  record,
  start,
  withItem,
} from "./codex-actions-fixtures.ts";

const read = (
  records: Parameters<typeof codexActions>[0],
  window = { start, end },
) => codexActions(records, window);

test("a matched Codex command exports its reviewed name and observed result interval", () => {
  assert.deepEqual(
    read([
      record(call, 5),
      record(completed, 10, "event_msg"),
      record(output, 15),
    ]),
    {
      partial: false,
      actions: [
        {
          sequence: 1,
          action: "acceptance-check",
          outcome: "completed",
          exitCode: 0,
          start: record(call, 5).timestamp,
          end: record(output, 15).timestamp,
          timing: "call-to-result",
        },
      ],
    },
  );
});

test("ambiguous completion never supplies command identity or exit code", () => {
  const { actions } = read([
    record(call, 5),
    record(completed, 10, "event_msg"),
    record(completed, 11, "event_msg"),
    record(output, 15),
  ]);
  assert.equal(actions[0]!.action, "unknown");
  assert.equal(actions[0]!.outcome, "unknown");
  assert.equal(actions[0]!.exitCode, undefined);
  assert.equal(actions[0]!.timing, "call-to-result");
});

test("a continuation window excludes prior calls and leaves missing results unknown", () => {
  const { actions } = read([
    record(call, -10),
    record(output, 1),
    record(call, 5),
  ]);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.sequence, 1);
  assert.equal(actions[0]!.outcome, "unknown");
  assert.equal(actions[0]!.timing, "unknown");
  assert.equal(actions[0]!.end, actions[0]!.start);
});

for (const [name, changes] of [
  ["a source other than the unified exec startup", { source: "agent" }],
  [
    "a shell that is not invoked as login -lc",
    { command: ["sh", "-c", "sh ./acceptance-check.sh"] },
  ],
  [
    "a command array of another length",
    { command: ["/bin/zsh", "-lc", "sh ./acceptance-check.sh", "x"] },
  ],
  [
    "a command that differs from the call input",
    { command: ["/bin/zsh", "-lc", "npm test"] },
  ],
  ["a command that is not a string", { command: ["/bin/zsh", "-lc", 7] }],
  ["a status that is neither completed nor failed", { status: "running" }],
  ["a non-integer exit code", { exit_code: "0" }],
  ["a negative exit code", { exit_code: -1 }],
  ["an exit code above 255", { exit_code: 256 }],
])
  test(`${name} leaves the action unverified`, () => {
    const { actions } = read([
      record(call, 5),
      record(withItem(changes as Record<string, unknown>), 10, "event_msg"),
      record(output, 15),
    ]);
    assert.equal(actions[0]!.action, "unknown");
    assert.equal(actions[0]!.outcome, "unknown");
    assert.equal(actions[0]!.exitCode, undefined);
  });

test("a call without an output is never verified even with a completion", () => {
  const { actions } = read([
    record(call, 5),
    record(completed, 10, "event_msg"),
  ]);
  assert.equal(actions[0]!.outcome, "unknown");
  assert.equal(actions[0]!.timing, "unknown");
});

test("a failed command keeps its exit code and a single-quoted call form still matches", () => {
  const { actions } = read([
    record(
      {
        ...call,
        input: "tools.exec_command({cmd:'sh ./acceptance-check.sh'})",
      },
      5,
    ),
    record(withItem({ status: "failed", exit_code: 2 }), 10, "event_msg"),
    record(output, 15),
  ]);
  assert.equal(actions[0]!.action, "acceptance-check");
  assert.equal(actions[0]!.outcome, "failed");
  assert.equal(actions[0]!.exitCode, 2);
});

test("a verified command with no reviewed name keeps its outcome but exports no name", () => {
  const { actions } = read(exchange("c1", "echo private-argument", 5));
  assert.equal(actions[0]!.action, "unknown");
  assert.equal(actions[0]!.outcome, "completed");
  assert.equal(actions[0]!.exitCode, 0);
});

test("repeated reviewed commands are each sequenced without implying a retry", () => {
  const { actions } = read([
    ...exchange("a", "npm test", 5),
    ...exchange("b", "npm test", 20),
    ...exchange("c", "git status --short", 40),
  ]);
  assert.deepEqual(
    actions.map(({ sequence, action }) => [sequence, action]),
    [
      [1, "npm-test"],
      [2, "npm-test"],
      [3, "git-status"],
    ],
  );
});

test("a repeated call ID makes the first action unknown and adds no action", () => {
  const { actions, partial } = read([
    record(call, 5),
    record(completed, 10, "event_msg"),
    record(call, 12),
    record(output, 15),
  ]);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.action, "unknown");
  assert.equal(actions[0]!.outcome, "unknown");
  assert.equal(partial, false);
});

test("a repeated output for one call ID makes the action unknown", () => {
  const { actions } = read([
    record(call, 5),
    record(completed, 10, "event_msg"),
    record(output, 15),
    record(output, 16),
  ]);
  assert.equal(actions[0]!.outcome, "unknown");
});

test("exec calls beyond the 32-action cap are dropped and the turn is partial", () => {
  const records: ReturnType<typeof record>[] = [];
  for (let index = 0; index < 40; index++)
    records.push(...exchange(`call-${index}`, "npm test", 2 + index * 10));
  const { actions, partial } = read(records);
  assert.equal(actions.length, 32);
  assert.deepEqual(
    actions.map(({ sequence }) => sequence),
    Array.from({ length: 32 }, (_, index) => index + 1),
  );
  assert.equal(partial, true);
});

test("exactly 32 exec calls fit without marking the turn partial", () => {
  const records: ReturnType<typeof record>[] = [];
  for (let index = 0; index < 32; index++)
    records.push(...exchange(`call-${index}`, "npm test", 2 + index * 10));
  const { actions, partial } = read(records);
  assert.equal(actions.length, 32);
  assert.equal(partial, false);
});

test("an ignored non-exec tool marks the turn partial without adding an action", () => {
  const { actions, partial } = read([
    record(
      {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "x",
        input: "private",
      },
      3,
    ),
    ...exchange("c1", "npm test", 5),
  ]);
  assert.equal(actions.length, 1);
  assert.equal(partial, true);
});

test("a call outside the measured window does not make the turn partial", () => {
  const { partial } = read([
    record(
      {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "x",
        input: "p",
      },
      -50,
    ),
    ...exchange("c1", "npm test", 5),
  ]);
  assert.equal(partial, false);
});
