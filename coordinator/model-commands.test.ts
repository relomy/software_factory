// The shell commands a model ran, as read from its native session record: both providers, no allow-list, no cap.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  modelCommandsLine,
  modelCommandsSection,
  parseModelCommands,
  readModelCommands,
} from "./model-commands.ts";

const at = (seconds: number) =>
  new Date(
    Date.parse("2026-12-15T10:00:00.000Z") + seconds * 1000,
  ).toISOString();
const jsonl = (records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join("\n");

const claudeCall = (id: string, command: string, seconds: number) => ({
  type: "assistant",
  timestamp: at(seconds),
  message: {
    role: "assistant",
    content: [
      { type: "text", text: "running" },
      { type: "tool_use", id, name: "Bash", input: { command } },
    ],
  },
});
const claudeResult = (
  id: string,
  seconds: number,
  content: string,
  isError = false,
) => ({
  type: "user",
  timestamp: at(seconds),
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content,
        ...(isError ? { is_error: true } : {}),
      },
    ],
  },
});

const codexDone = (command: string, exitCode: number, seconds: number) => ({
  type: "event_msg",
  timestamp: at(seconds),
  payload: {
    type: "item_completed",
    item: {
      type: "CommandExecution",
      source: "unified_exec_startup",
      command: ["/bin/zsh", "-lc", command],
      status: exitCode === 0 ? "completed" : "failed",
      exit_code: exitCode,
      duration_ms: 1500,
      aggregated_output: "private-output",
    },
  },
});

test("a Claude Bash call carries its exit code, error flag and duration from the matching result", () => {
  const read = parseModelCommands(
    "claude",
    jsonl([
      claudeCall("a", "git status", 0),
      claudeResult("a", 2, "clean"),
      claudeCall("b", "npm test", 3),
      claudeResult("b", 8, "Exit code 1\nboom", true),
      claudeCall("c", "cat <<EOF", 9),
      claudeResult("c", 9, "interrupted", true),
      claudeCall("d", "sleep 1", 10),
    ]),
  );
  assert.deepEqual(read.commands, [
    { command: "git status", error: false, durationMs: 2000 },
    { command: "npm test", exitCode: 1, error: true, durationMs: 5000 },
    { command: "cat <<EOF", error: true, durationMs: 0 },
    { command: "sleep 1" },
  ]);
  assert.equal(read.partial, false);
});

test("a Codex command execution is recorded whatever the command, with its exit code", () => {
  const read = parseModelCommands(
    "codex",
    jsonl([
      codexDone("git status", 0, 1),
      codexDone("cat <<'EOF' > x\nboom", 2, 2),
      codexDone("npx husky", 127, 3),
    ]),
  );
  assert.deepEqual(read.commands, [
    { command: "git status", exitCode: 0, error: false, durationMs: 1500 },
    {
      command: "cat <<'EOF' > x\nboom",
      exitCode: 2,
      error: true,
      durationMs: 1500,
    },
    { command: "npx husky", exitCode: 127, error: true, durationMs: 1500 },
  ]);
});

test("more than 32 commands are all recorded", () => {
  const records = Array.from({ length: 80 }, (_, i) =>
    codexDone(`echo ${i}`, i % 10 === 0 ? 1 : 0, i),
  );
  const read = parseModelCommands("codex", jsonl(records));
  assert.equal(read.commands.length, 80);
  assert.equal(read.commands.filter((entry) => entry.error).length, 8);
});

test("very long command text is bounded and says so", () => {
  const read = parseModelCommands(
    "codex",
    jsonl([codexDone(`echo ${"x".repeat(5000)}`, 1, 0)]),
  );
  const [entry] = read.commands;
  assert.ok(entry!.command.length <= 1000);
  assert.equal(entry!.commandTruncated, true);
});

test("a line that is not JSON makes the read partial and the other commands stay", () => {
  const read = parseModelCommands(
    "codex",
    `${jsonl([codexDone("a", 0, 0)])}\n{not json\n${jsonl([codexDone("b", 1, 1)])}`,
  );
  assert.equal(read.commands.length, 2);
  assert.equal(read.partial, true);
});

test("reading a session file returns its commands and the path, or null when it is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-commands-"));
  const path = join(dir, "session.jsonl");
  await writeFile(path, jsonl([codexDone("ls", 0, 0)]));
  const read = await readModelCommands("codex", path);
  assert.equal(read?.sessionPath, path);
  assert.equal(read?.commands.length, 1);
  assert.equal(await readModelCommands("codex", join(dir, "none")), null);
});

test("the report line counts every command and the failed ones", () => {
  assert.equal(
    modelCommandsLine([
      { command: "a", error: false },
      { command: "b", exitCode: 1, error: true },
      { command: "c" },
    ]),
    "Model commands: 3, 1 failed",
  );
});

test("the section lists the first failing commands and never a home path", () => {
  const commands = Array.from({ length: 8 }, (_, i) => ({
    command: `fail ${i} /Users/factory/secret`,
    exitCode: i + 1,
    error: true,
  }));
  const section = modelCommandsSection([
    { sessionPath: "/Users/factory/.claude/projects/x/s.jsonl", commands },
  ]);
  assert.ok(section && "body" in section);
  assert.equal(section.title, "Model commands: 8, 8 failed");
  assert.match(section.body, /fail 0 .* exit 1/u);
  assert.doesNotMatch(section.body, /fail 5/u);
  assert.match(section.body, /kept locally/u);
  assert.doesNotMatch(section.body, /\/Users\//u);
  assert.equal(modelCommandsSection([]), undefined);
});
