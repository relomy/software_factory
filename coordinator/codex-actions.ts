import { constants } from "node:fs";
import { open } from "node:fs/promises";

// A Codex rollout record, as far as the action reader looks at it.
interface CodexItem {
  type?: string;
  command?: unknown[];
  source?: string;
  status?: string;
  exit_code?: number;
}

interface CodexPayload {
  type?: string;
  name?: string;
  call_id?: string;
  input?: string;
  item?: CodexItem;
}

interface CodexRecord {
  timestamp?: string;
  type?: string;
  payload?: CodexPayload;
}

interface CodexWindow {
  start: string;
  end: string;
}

// An `exec` call in the window, with the completion and the output matched to it so far.
interface PendingCall {
  call: CodexPayload;
  at: string | undefined;
  completions: CodexItem[];
  output?: string;
  ambiguous?: boolean;
}

const maxBytes = 4 * 1024 * 1024;
const maxActions = 32;
export const codexActionNames = [
  "acceptance-check",
  "git-status",
  "git-diff",
  "npm-test",
  "npm-lint",
];
const commands = new Map([
  ["sh ./acceptance-check.sh", "acceptance-check"],
  ["git status", "git-status"],
  ["git status --short", "git-status"],
  ["git diff", "git-diff"],
  ["git diff --stat", "git-diff"],
  ["npm test", "npm-test"],
  ["npm run lint", "npm-lint"],
]);

// Reads at most the last 4 MiB, skipping lines that are not JSON. Either shortfall makes the result partial.
export async function readCodexActions(path: string, window: CodexWindow) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const position = Math.max(0, stat.size - maxBytes);
    const buffer = Buffer.alloc(stat.size - position);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    // A tail window begins inside a line that cannot be parsed.
    if (position > 0) lines.shift();
    let skipped = false;
    const records: CodexRecord[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line) as CodexRecord);
      } catch {
        skipped = true;
      }
    }
    const reaches =
      Date.parse(records[0]?.timestamp as string) <= Date.parse(window.start);
    const result = codexActions(records, window);
    return {
      actions: result.actions,
      partial: result.partial || skipped || (position > 0 && !reaches),
    };
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}

export function codexActions(records: CodexRecord[], window: CodexWindow) {
  const start = Date.parse(window.start);
  const end = Date.parse(window.end);
  const calls = new Map<string, PendingCall>();
  let current: PendingCall | undefined;
  // Set when a tool call in the window is not reported: over the cap, not exec, or without a usable call ID.
  let partial = false;
  for (const record of records) {
    const at = Date.parse(record?.timestamp as string);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    const payload = record.payload;
    if (
      record.type === "response_item" &&
      payload?.type === "custom_tool_call"
    ) {
      if (current && !current.output) current.ambiguous = true;
      current = undefined;
      if (payload.name !== "exec" || typeof payload.call_id !== "string") {
        partial = true;
        continue;
      }
      if (calls.has(payload.call_id)) {
        calls.get(payload.call_id)!.ambiguous = true;
        continue;
      }
      if (calls.size >= maxActions) {
        partial = true;
        continue;
      }
      current = { call: payload, at: record.timestamp, completions: [] };
      calls.set(payload.call_id, current);
    } else if (
      record.type === "event_msg" &&
      payload?.type === "item_completed" &&
      payload.item?.type === "CommandExecution" &&
      current &&
      !current.output
    ) {
      if (current.completions.length) current.ambiguous = true;
      else current.completions.push(payload.item);
    } else if (
      record.type === "response_item" &&
      payload?.type === "custom_tool_call_output"
    ) {
      const match = calls.get(payload.call_id!);
      if (!match) continue;
      if (match.output || at < Date.parse(match.at!)) match.ambiguous = true;
      else match.output = record.timestamp!;
    }
  }
  const actions = Array.from(calls.values(), (entry, index) => {
    const [item] = entry.completions;
    const command = item?.command?.[2];
    const verified =
      entry.output &&
      !entry.ambiguous &&
      item?.source === "unified_exec_startup" &&
      item.command?.length === 3 &&
      item.command[1] === "-lc" &&
      typeof command === "string" &&
      typeof entry.call.input === "string" &&
      (entry.call.input.includes(JSON.stringify(command)) ||
        (!command.includes("'") &&
          entry.call.input.includes("'" + command + "'"))) &&
      ["completed", "failed"].includes(item.status!) &&
      Number.isInteger(item.exit_code) &&
      item.exit_code! >= 0 &&
      item.exit_code! <= 255;
    return {
      sequence: index + 1,
      action: verified ? (commands.get(command) ?? "unknown") : "unknown",
      outcome: verified
        ? item.exit_code === 0
          ? "completed"
          : "failed"
        : "unknown",
      ...(verified ? { exitCode: item.exit_code } : {}),
      start: entry.at,
      end: entry.output ?? entry.at,
      timing: entry.output ? "call-to-result" : "unknown",
    };
  });
  return { actions, partial };
}
