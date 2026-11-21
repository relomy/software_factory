import { constants } from "node:fs";
import { open } from "node:fs/promises";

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

export async function readCodexActions(path, window) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) return null;
    const records = buffer
      .toString("utf8", 0, bytesRead)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return codexActions(records, window);
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}

export function codexActions(records, window) {
  const start = Date.parse(window.start);
  const end = Date.parse(window.end);
  const calls = new Map();
  let current;
  for (const record of records) {
    const at = Date.parse(record?.timestamp);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    const payload = record.payload;
    if (
      record.type === "response_item" &&
      payload?.type === "custom_tool_call"
    ) {
      if (current && !current.output) current.ambiguous = true;
      current = undefined;
      if (payload.name !== "exec" || typeof payload.call_id !== "string")
        continue;
      if (calls.has(payload.call_id)) {
        calls.get(payload.call_id).ambiguous = true;
        continue;
      }
      if (calls.size >= maxActions) continue;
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
      const match = calls.get(payload.call_id);
      if (!match) continue;
      if (match.output || at < Date.parse(match.at)) match.ambiguous = true;
      else match.output = record.timestamp;
    }
  }
  return Array.from(calls.values(), (entry, index) => {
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
      ["completed", "failed"].includes(item.status) &&
      Number.isInteger(item.exit_code) &&
      item.exit_code >= 0 &&
      item.exit_code <= 255;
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
}
