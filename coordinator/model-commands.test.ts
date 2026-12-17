// The shell commands a model ran, as read from its native session record: both providers, no allow-list, no cap.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseModelCommands, readModelCommands } from "./model-commands.ts";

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
      duration: { secs: 1, nanos: 500000000 },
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

const codexItem = (command: unknown) => ({
  type: "event_msg",
  timestamp: at(0),
  payload: {
    type: "item_completed",
    item: { type: "CommandExecution", command, exit_code: 0 },
  },
});

test("a Codex command is read whether it is a shell wrapper, a plain argv or a string", () => {
  const read = parseModelCommands(
    "codex",
    jsonl([
      codexItem(["bash", "-lc", "npm test"]),
      codexItem(["git", "status", "--short"]),
      codexItem(["sh", "-c", "echo hi"]),
      codexItem("git diff --stat"),
      codexItem(["ls"]),
      codexItem([]),
      codexItem(7),
    ]),
  );
  assert.deepEqual(
    read.commands.map((entry) => entry.command),
    ["npm test", "git status --short", "echo hi", "git diff --stat", "ls"],
  );
});

test("a Codex argv is unwrapped only from a known shell", () => {
  const read = parseModelCommands(
    "codex",
    jsonl([
      codexItem(["git", "-c", "user.name=x", "commit"]),
      codexItem(["bash", "-lc", "a", "b"]),
      codexItem(["/usr/bin/zsh", "-c", "echo hi"]),
      codexItem(["env", "-c", "x"]),
    ]),
  );
  assert.deepEqual(
    read.commands.map((entry) => entry.command),
    ["git -c user.name=x commit", "a", "echo hi", "env -c x"],
  );
});

test("a Codex duration is read from its seconds and nanoseconds", () => {
  const read = parseModelCommands("codex", jsonl([codexDone("ls", 0, 0)]));
  assert.equal(read.commands[0]!.durationMs, 1500);
});

test("a Claude Bash call that a resumed session repeats is one command", () => {
  const call = claudeCall("a", "npm test", 0);
  const read = parseModelCommands(
    "claude",
    jsonl([
      call,
      claudeResult("a", 2, "Exit code 1\nboom", true),
      call,
      claudeResult("a", 2, "Exit code 1\nboom", true),
    ]),
  );
  assert.deepEqual(read.commands, [
    { command: "npm test", exitCode: 1, error: true, durationMs: 2000 },
  ]);
});

const sessionDir = () => mkdtemp(join(tmpdir(), "model-commands-"));

test("reading a session file returns its commands and the path", async () => {
  const path = join(await sessionDir(), "session.jsonl");
  await writeFile(path, jsonl([codexDone("ls", 0, 0)]));
  const read = await readModelCommands("codex", path);
  assert.equal(read.sessionPath, path);
  assert.equal(read.commands.length, 1);
  assert.equal(read.unavailable, undefined);
});

test("a multi-megabyte session file is read in full, line by line, not skipped for its size", async () => {
  const path = join(await sessionDir(), "session.jsonl");
  const noise = JSON.stringify({ type: "noise", pad: "x".repeat(200) });
  const records = Array.from({ length: 15000 }, () => noise);
  records.splice(7000, 0, jsonl([codexDone("middle", 0, 0)]));
  records.push(jsonl([codexDone("last", 0, 0)]));
  await writeFile(path, records.join("\n"));
  assert.ok((await stat(path)).size > 3 << 20);
  const read = await readModelCommands("codex", path);
  assert.deepEqual(
    read.commands.map((entry) => entry.command),
    ["middle", "last"],
  );
  assert.equal(read.unavailable, undefined);
  assert.equal(read.partial, undefined);
});

test("a subagents directory that is a symbolic link is not followed", async () => {
  const dir = await sessionDir();
  const path = join(dir, "s1.jsonl");
  const elsewhere = join(dir, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(path, jsonl([claudeCall("a", "main one", 0)]));
  await writeFile(
    join(elsewhere, "agent-x.jsonl"),
    jsonl([claudeCall("b", "outside", 0)]),
  );
  await mkdir(join(dir, "s1"));
  await symlink(elsewhere, join(dir, "s1", "subagents"));
  const read = await readModelCommands("claude", path);
  assert.deepEqual(
    read.commands.map((entry) => entry.command),
    ["main one"],
  );
  assert.equal(read.partial, true);
});

test("a session file that is missing or not a file is recorded as unavailable, not as no commands", async () => {
  const dir = await sessionDir();
  const missing = join(dir, "none.jsonl");
  assert.deepEqual(await readModelCommands("claude", missing), {
    provider: "claude",
    sessionPath: missing,
    commands: [],
    unavailable: true,
  });
  assert.equal((await readModelCommands("claude", dir)).unavailable, true);
});

test("a Claude session's subagent transcripts beside it are included", async () => {
  const dir = await sessionDir();
  const path = join(dir, "s1.jsonl");
  await mkdir(join(dir, "s1", "subagents"), { recursive: true });
  await writeFile(path, jsonl([claudeCall("a", "main one", 0)]));
  await writeFile(
    join(dir, "s1", "subagents", "agent-x.jsonl"),
    jsonl([
      { ...claudeCall("b", "sub one", 0), isSidechain: true },
      { ...claudeResult("b", 1, "Exit code 2", true), isSidechain: true },
    ]),
  );
  const read = await readModelCommands("claude", path);
  assert.deepEqual(
    read.commands.map((entry) => [entry.command, entry.exitCode]),
    [
      ["main one", undefined],
      ["sub one", 2],
    ],
  );
});
