// The shell commands a model ran in a turn, read from its native session record: a Claude `Bash` tool call or a Codex
// command execution. Every command is kept, with its exit code or error flag and duration where the provider gives
// them. The session path stays in local state; the report line and section never carry it.
import { constants } from "node:fs";
import { open } from "node:fs/promises";

export interface ModelCommand {
  command: string;
  commandTruncated?: true;
  exitCode?: number;
  error?: boolean;
  durationMs?: number;
}

export interface ModelCommandsRecord {
  sessionPath?: string;
  commands: ModelCommand[];
  partial?: true;
}

const MAX_COMMAND_CHARS = 1000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const FAILURES_SHOWN = 5;

const bound = (text: string) =>
  text.length > MAX_COMMAND_CHARS
    ? {
        command: text.slice(0, MAX_COMMAND_CHARS),
        commandTruncated: true as const,
      }
    : { command: text };

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: { command?: unknown };
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

interface SessionLine {
  timestamp?: string;
  type?: string;
  message?: { content?: unknown };
  payload?: {
    type?: string;
    item?: {
      type?: string;
      command?: unknown[];
      exit_code?: number;
      duration_ms?: number;
    };
  };
}

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: unknown })?.text ?? "").join("")
      : "";

/** The commands in a native session record's text. A line that is not JSON makes the read partial. */
export function parseModelCommands(
  provider: "claude" | "codex",
  text: string,
): { commands: ModelCommand[]; partial: boolean } {
  const commands: ModelCommand[] = [];
  const pending = new Map<string, { entry: ModelCommand; at: number }>();
  let partial = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: SessionLine;
    try {
      record = JSON.parse(line) as SessionLine;
    } catch {
      partial = true;
      continue;
    }
    if (provider === "codex") {
      const item = record?.payload?.item;
      if (
        record?.type !== "event_msg" ||
        record.payload?.type !== "item_completed" ||
        item?.type !== "CommandExecution" ||
        typeof item.command?.[2] !== "string"
      )
        continue;
      commands.push({
        ...bound(item.command[2]),
        ...(Number.isInteger(item.exit_code)
          ? { exitCode: item.exit_code, error: item.exit_code !== 0 }
          : {}),
        ...(typeof item.duration_ms === "number"
          ? { durationMs: item.duration_ms }
          : {}),
      });
      continue;
    }
    const content = record?.message?.content;
    if (!Array.isArray(content)) continue;
    const at = Date.parse(record.timestamp as string);
    for (const block of content as Block[]) {
      if (
        block?.type === "tool_use" &&
        block.name === "Bash" &&
        typeof block.input?.command === "string" &&
        typeof block.id === "string"
      ) {
        const entry = bound(block.input.command) as ModelCommand;
        commands.push(entry);
        pending.set(block.id, { entry, at });
      } else if (
        block?.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        const match = pending.get(block.tool_use_id);
        if (!match) continue;
        pending.delete(block.tool_use_id);
        match.entry.error = block.is_error === true;
        const code = /^Exit code (\d+)/u.exec(textOf(block.content));
        if (code) match.entry.exitCode = Number(code[1]);
        if (Number.isFinite(at) && Number.isFinite(match.at))
          match.entry.durationMs = Math.max(0, at - match.at);
      }
    }
  }
  return { commands, partial };
}

/** Reads a native session file and its commands, or null when the file cannot be read as a regular file. */
export async function readModelCommands(
  provider: "claude" | "codex",
  path: string,
): Promise<ModelCommandsRecord | null> {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const { commands, partial } = parseModelCommands(
      provider,
      buffer.toString("utf8", 0, bytesRead),
    );
    return { sessionPath: path, commands, ...(partial ? { partial } : {}) };
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}

const failed = (entry: ModelCommand) =>
  entry.error === true || (entry.exitCode ?? 0) !== 0;

/** The one report line: how many commands the model ran and how many failed. */
export const modelCommandsLine = (commands: readonly ModelCommand[]) =>
  `Model commands: ${commands.length}, ${commands.filter(failed).length} failed`;

// A command line in a published section: one line, no home directory.
const publishable = (text: string) =>
  text.replace(/\/(?:Users|home)\/[^/\s'"]+/gu, "~").replace(/\s+/gu, " ");

/** The collapsed section for a run: the line as its title and the first failing commands in it, or none when the
 * model ran no commands. */
export function modelCommandsSection(
  records: readonly ModelCommandsRecord[],
): { title: string; body: string } | undefined {
  const commands = records.flatMap((record) => record.commands);
  if (!commands.length) return undefined;
  const failures = commands.filter(failed);
  const shown = failures.slice(0, FAILURES_SHOWN).map((entry) => {
    const result =
      entry.exitCode === undefined ? "error" : `exit ${entry.exitCode}`;
    return `- \`${publishable(entry.command).replaceAll("`", "'")}\`${entry.commandTruncated ? " (command text cut)" : ""} — ${result}`;
  });
  const more = failures.length - shown.length;
  return {
    title: modelCommandsLine(commands),
    body: [
      ...(shown.length ? ["Failing commands:", "", ...shown] : []),
      ...(more > 0 ? [`- ... ${more} more`] : []),
      ...(records.some((record) => record.partial)
        ? ["", "The session record was only partly readable."]
        : []),
      "",
      "The session transcript is kept locally for this run.",
    ].join("\n"),
  };
}
