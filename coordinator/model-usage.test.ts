// The token usage read from a native session record, with the reader the shell commands use (#1084).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseModelCommands, readModelCommands } from "./model-commands.ts";
import { sumUsage, usageTally } from "./model-usage.ts";

const jsonl = (records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join("\n");

// A Claude assistant record as Claude Code writes it: one record per content block, the message's usage on each.
const claudeTurn = (
  id: string,
  usage: {
    input: number;
    output: number;
    read: number;
    write: number;
  },
  extra: Record<string, unknown> = {},
) => ({
  type: "assistant",
  uuid: `uuid-${id}-${Math.random()}`,
  timestamp: "2026-12-15T10:00:00.000Z",
  ...extra,
  message: {
    id,
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text: "ok" }],
    usage: {
      input_tokens: usage.input,
      output_tokens: usage.output,
      cache_read_input_tokens: usage.read,
      cache_creation_input_tokens: usage.write,
      service_tier: "standard",
    },
  },
});

const codexCount = (
  total: { input: number; cached: number; output: number },
  last: { input: number; cached: number; output: number },
) => {
  const shape = (u: { input: number; cached: number; output: number }) => ({
    input_tokens: u.input,
    cached_input_tokens: u.cached,
    output_tokens: u.output,
    reasoning_output_tokens: 3,
    total_tokens: u.input + u.output,
  });
  return {
    type: "event_msg",
    timestamp: "2026-12-15T10:00:00.000Z",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: shape(total),
        last_token_usage: shape(last),
        model_context_window: 258400,
      },
    },
  };
};

test("Claude usage sums every assistant message and peak context is the largest prompt", () => {
  const read = parseModelCommands(
    "claude",
    jsonl([
      claudeTurn("m1", { input: 10, output: 100, read: 0, write: 5000 }),
      claudeTurn("m2", { input: 4, output: 50, read: 5000, write: 200 }),
      claudeTurn("m3", { input: 2, output: 20, read: 5200, write: 10 }),
    ]),
  );
  assert.deepEqual(read.usage, {
    input: 16,
    output: 170,
    cacheRead: 10200,
    cacheWrite: 5210,
    peakContext: 5212,
  });
});

test("a Claude message written as several records is counted once", () => {
  const turn = claudeTurn("m1", {
    input: 10,
    output: 100,
    read: 20,
    write: 30,
  });
  const read = parseModelCommands("claude", jsonl([turn, turn, turn]));
  assert.deepEqual(read.usage, {
    input: 10,
    output: 100,
    cacheRead: 20,
    cacheWrite: 30,
    peakContext: 60,
  });
});

test("Codex usage is the last cumulative total, with cached input split out", () => {
  const read = parseModelCommands(
    "codex",
    jsonl([
      codexCount(
        { input: 1000, cached: 400, output: 50 },
        { input: 1000, cached: 400, output: 50 },
      ),
      codexCount(
        { input: 3000, cached: 2000, output: 90 },
        { input: 2000, cached: 1600, output: 40 },
      ),
      codexCount(
        { input: 3000, cached: 2000, output: 90 },
        { input: 2000, cached: 1600, output: 40 },
      ),
    ]),
  );
  assert.deepEqual(read.usage, {
    input: 1000,
    output: 90,
    cacheRead: 2000,
    cacheWrite: 0,
    peakContext: 2000,
  });
});

test("a Codex rollout that a resume repeats is not counted twice", () => {
  const events = [
    codexCount(
      { input: 1000, cached: 0, output: 10 },
      { input: 1000, cached: 0, output: 10 },
    ),
    codexCount(
      { input: 2500, cached: 1000, output: 30 },
      { input: 1500, cached: 1000, output: 20 },
    ),
  ];
  const read = parseModelCommands("codex", jsonl([...events, ...events]));
  assert.equal(read.usage?.output, 30);
  assert.equal(read.usage?.cacheRead, 1000);
});

test("a session with no usage records reports none, not zero", () => {
  assert.equal(
    parseModelCommands("claude", jsonl([{ type: "user" }])).usage,
    undefined,
  );
  assert.equal(
    parseModelCommands(
      "codex",
      jsonl([
        { type: "event_msg", payload: { type: "token_count", info: null } },
      ]),
    ).usage,
    undefined,
  );
});

test("a message with a malformed usage block is not counted", () => {
  const bad = claudeTurn("m1", { input: 1, output: 1, read: 0, write: 0 });
  (bad.message.usage as Record<string, unknown>).input_tokens = "many";
  assert.equal(parseModelCommands("claude", jsonl([bad])).usage, undefined);
});

const directory = () => mkdtemp(join(tmpdir(), "model-usage-"));

test("a resumed Claude session and its subagent transcripts are counted once each", async () => {
  const root = await directory();
  const session = join(root, "s1.jsonl");
  const turn = claudeTurn("m1", {
    input: 10,
    output: 100,
    read: 0,
    write: 1000,
  });
  await writeFile(
    session,
    jsonl([
      turn,
      claudeTurn("m2", { input: 5, output: 40, read: 1000, write: 0 }),
      turn,
    ]),
  );
  await mkdir(join(root, "s1", "subagents"), { recursive: true });
  await writeFile(
    join(root, "s1", "subagents", "agent-a.jsonl"),
    jsonl([
      claudeTurn(
        "s1",
        { input: 3, output: 7, read: 9000, write: 0 },
        { isSidechain: true },
      ),
    ]),
  );
  await writeFile(
    join(root, "s1", "subagents", "agent-b.jsonl"),
    jsonl([claudeTurn("m1", { input: 10, output: 100, read: 0, write: 1000 })]),
  );
  const read = await readModelCommands("claude", session);
  assert.deepEqual(read.usage, {
    input: 18,
    output: 147,
    cacheRead: 10000,
    cacheWrite: 1000,
    peakContext: 1010,
  });
});

test("subagent usage is in the totals but the peak context is the main session's", async () => {
  const root = await directory();
  const session = join(root, "s3.jsonl");
  await writeFile(
    session,
    jsonl([claudeTurn("m1", { input: 10, output: 5, read: 0, write: 100 })]),
  );
  await mkdir(join(root, "s3", "subagents"), { recursive: true });
  await writeFile(
    join(root, "s3", "subagents", "agent-a.jsonl"),
    jsonl([claudeTurn("a1", { input: 1, output: 2, read: 50000, write: 0 })]),
  );
  const read = await readModelCommands("claude", session);
  assert.deepEqual(read.usage, {
    input: 11,
    output: 7,
    cacheRead: 50000,
    cacheWrite: 100,
    peakContext: 110,
  });
});

test("a Claude message with usage but no ID gives the session no usage", () => {
  const unkeyed = claudeTurn("m2", { input: 1, output: 1, read: 0, write: 0 });
  delete (unkeyed.message as { id?: string }).id;
  assert.equal(
    parseModelCommands(
      "claude",
      jsonl([
        claudeTurn("m1", { input: 1, output: 1, read: 0, write: 0 }),
        unkeyed,
      ]),
    ).usage,
    undefined,
  );
});

test("a Codex rollout with totals but no per-turn prompt size gives no usage", () => {
  const event = codexCount(
    { input: 1000, cached: 400, output: 50 },
    { input: 1000, cached: 400, output: 50 },
  );
  delete (event.payload.info as { last_token_usage?: unknown })
    .last_token_usage;
  assert.equal(parseModelCommands("codex", jsonl([event])).usage, undefined);
});

test("sumUsage adds the counts and keeps the largest peak context", () => {
  const usage = (n: number) => ({
    input: n,
    output: n,
    cacheRead: n,
    cacheWrite: n,
    peakContext: n * 10,
  });
  assert.deepEqual(sumUsage([usage(1), usage(3)]), {
    input: 4,
    output: 4,
    cacheRead: 4,
    cacheWrite: 4,
    peakContext: 30,
  });
});

test("an unreadable session or subagent transcript gives no usage", async () => {
  const root = await directory();
  assert.equal(
    (await readModelCommands("claude", join(root, "missing.jsonl"))).usage,
    undefined,
  );
  const session = join(root, "s2.jsonl");
  await writeFile(
    session,
    jsonl([claudeTurn("m1", { input: 1, output: 1, read: 1, write: 1 })]),
  );
  await mkdir(join(root, "s2", "subagents"), { recursive: true });
  await writeFile(join(root, "s2", "subagents", "agent-a.jsonl"), "{not json");
  const read = await readModelCommands("claude", session);
  assert.equal(read.partial, true);
  assert.equal(read.usage, undefined);
});

test("a Claude message with a malformed usage block gives the session no usage", () => {
  const bad = claudeTurn("m2", { input: 1, output: 1, read: 0, write: 0 });
  (bad.message.usage as Record<string, unknown>).input_tokens = "many";
  assert.equal(
    parseModelCommands(
      "claude",
      jsonl([
        claudeTurn("m1", { input: 1, output: 1, read: 0, write: 0 }),
        bad,
      ]),
    ).usage,
    undefined,
  );
});

test("usage that appears only in subagent files gives the session no usage", async () => {
  const root = await directory();
  const session = join(root, "s4.jsonl");
  await writeFile(session, jsonl([{ type: "user" }]));
  await mkdir(join(root, "s4", "subagents"), { recursive: true });
  await writeFile(
    join(root, "s4", "subagents", "agent-a.jsonl"),
    jsonl([claudeTurn("a1", { input: 1, output: 2, read: 3, write: 4 })]),
  );
  assert.equal((await readModelCommands("claude", session)).usage, undefined);
});

test("a message id seen in a subagent file and then in the main session is counted once, and is main", () => {
  const tally = usageTally();
  const block = {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 90,
  };
  tally.claude("m1", block, false);
  tally.claude("m1", block, true);
  assert.deepEqual(tally.result(), {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 90,
    peakContext: 100,
  });
});
