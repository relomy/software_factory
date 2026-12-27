// The shell commands a model ran in a turn, read from its native session record: a Claude `Bash` tool call or a Codex
// command execution. Every command is kept, with its exit code or error flag and duration where the provider gives
// them. The session path stays in local state; the run comment never carries it (`run-comment.ts` lays the section out).
// The session's token usage is read in the same pass and handed to `model-usage.ts`'s tally.
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { usageTally, type TokenUsage } from "./model-usage.ts";

export interface ModelCommand {
  command: string;
  commandTruncated?: true;
  exitCode?: number;
  error?: boolean;
  durationMs?: number;
}

export interface ModelCommandsRecord {
  provider?: "claude" | "codex";
  sessionPath?: string;
  commands: ModelCommand[];
  // Absent when the session gave no usage numbers or could not be read in full: not reported, which is not zero.
  usage?: TokenUsage;
  partial?: true;
  // The session file could not be found or read: its commands are unknown, not none.
  unavailable?: true;
  // The session was the standards review's (ADR 0020), not the phase's own: its commands are not the review's.
  standardsReview?: true;
}

/** A session record whose commands and usage are unknown: the session could not be read, or a turn ended without
 * returning, which leaves the host's record of the session short. */
export function unavailableModelCommands(): ModelCommandsRecord {
  return { commands: [], unavailable: true };
}

/** `list` with `record` added. A resumed turn reads the same session file again, with the earlier turns' commands in
 * it: it replaces the record already kept for that file. */
export function upsertSession(
  list: ModelCommandsRecord[],
  record: ModelCommandsRecord,
): ModelCommandsRecord[] {
  return [
    ...list.filter(({ sessionPath }) => sessionPath !== record.sessionPath),
    record,
  ];
}

/** The review session's commands, or undefined when no record of them can be trusted (none read, or one unreadable).
 * The standards review's session (ADR 0020) is not the review's: the audit is not checked against its commands. */
export function reviewSessionCommands(
  allRecords: ModelCommandsRecord[] | undefined,
) {
  const records = allRecords?.filter((record) => !record.standardsReview);
  return records?.length && !records.some((record) => record.unavailable)
    ? records.flatMap((record) => record.commands)
    : undefined;
}

const MAX_COMMAND_CHARS = 1000;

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
  message?: { id?: unknown; content?: unknown; usage?: unknown };
  payload?: {
    type?: string;
    info?: { total_token_usage?: unknown; last_token_usage?: unknown } | null;
    item?: {
      type?: string;
      command?: unknown;
      exit_code?: number;
      duration?: { secs?: number; nanos?: number };
    };
  };
}

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: unknown })?.text ?? "").join("")
      : "";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "ash"]);

// Codex gives the command as a shell wrapper (`["bash", "-lc", script]`), a plain argv or a string.
function codexCommandText(command: unknown) {
  if (typeof command === "string") return command || undefined;
  if (
    !Array.isArray(command) ||
    !command.length ||
    !command.every((part) => typeof part === "string")
  )
    return undefined;
  const shell = basename(command[0]!);
  return command.length >= 3 &&
    SHELLS.has(shell) &&
    ["-c", "-lc"].includes(command[1]!)
    ? command[2]
    : command.join(" ");
}

/** A reader fed one session line at a time. A line that is not JSON makes the read partial. */
function commandReader(
  provider: "claude" | "codex",
  tally: ReturnType<typeof usageTally>,
  main: boolean,
) {
  const commands: ModelCommand[] = [];
  // A resumed Claude session repeats earlier records, tool calls included: a call counts once, by its ID.
  const claudeCalls = new Map<
    string,
    { entry: ModelCommand; at: number; settled?: true }
  >();
  let partial = false;
  const readCodex = (record: SessionLine) => {
    const item = record.payload?.item;
    if (
      record.type === "event_msg" &&
      record.payload?.type === "token_count" &&
      record.payload.info
    )
      tally.codex(record.payload.info);
    if (
      record.type !== "event_msg" ||
      record.payload?.type !== "item_completed" ||
      item?.type !== "CommandExecution"
    )
      return;
    const command = codexCommandText(item.command);
    if (command === undefined) return;
    const { secs, nanos } = item.duration ?? {};
    commands.push({
      ...bound(command),
      ...(Number.isInteger(item.exit_code)
        ? { exitCode: item.exit_code, error: item.exit_code !== 0 }
        : {}),
      ...(typeof secs === "number"
        ? { durationMs: Math.round(secs * 1000 + (nanos ?? 0) / 1e6) }
        : {}),
    });
  };
  const readClaude = (record: SessionLine) => {
    if (record.type === "assistant" && record.message?.usage)
      tally.claude(record.message.id, record.message.usage, main);
    const content = record.message?.content;
    if (!Array.isArray(content)) return;
    const at = Date.parse(record.timestamp as string);
    for (const block of content as Block[]) {
      if (
        block?.type === "tool_use" &&
        block.name === "Bash" &&
        typeof block.input?.command === "string" &&
        typeof block.id === "string"
      ) {
        if (claudeCalls.has(block.id)) continue;
        const entry = bound(block.input.command) as ModelCommand;
        commands.push(entry);
        claudeCalls.set(block.id, { entry, at });
      } else if (
        block?.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        const match = claudeCalls.get(block.tool_use_id);
        if (!match || match.settled) continue;
        match.settled = true;
        match.entry.error = block.is_error === true;
        const code = /^Exit code (\d+)/u.exec(textOf(block.content));
        if (code) match.entry.exitCode = Number(code[1]);
        if (Number.isFinite(at) && Number.isFinite(match.at))
          match.entry.durationMs = Math.max(0, at - match.at);
      }
    }
  };
  return {
    push(line: string) {
      if (!line.trim()) return;
      let record: SessionLine;
      try {
        record = JSON.parse(line) as SessionLine;
      } catch {
        partial = true;
        return;
      }
      if (record && typeof record === "object")
        (provider === "codex" ? readCodex : readClaude)(record);
    },
    result: () => ({ commands, partial, usage: tally.result() }),
  };
}

/** The commands in a native session record's text. A line that is not JSON makes the read partial. */
export function parseModelCommands(
  provider: "claude" | "codex",
  text: string,
): { commands: ModelCommand[]; partial: boolean; usage?: TokenUsage } {
  const reader = commandReader(provider, usageTally(), true);
  for (const line of text.split("\n")) reader.push(line);
  return reader.result();
}

// The commands in one session file, read line by line whatever its size, or null when it is not a readable regular file.
async function readFileCommands(
  provider: "claude" | "codex",
  path: string,
  tally: ReturnType<typeof usageTally>,
  main: boolean,
) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    if (!(await file.stat()).isFile()) return null;
    const reader = commandReader(provider, tally, main);
    const lines = createInterface({
      input: file.createReadStream({ encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) reader.push(line);
    return reader.result();
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}

// Claude keeps a subagent's transcript beside its parent session: `<session>/subagents/agent-*.jsonl`.
async function subagentFiles(sessionPath: string) {
  const directory = join(sessionPath.replace(/\.jsonl$/u, ""), "subagents");
  try {
    // A symbolic link is not followed, as with each file below it.
    if (!(await lstat(directory)).isDirectory()) return null;
    return (await readdir(directory))
      .filter((name) => /^agent-.+\.jsonl$/u.test(name))
      .sort()
      .map((name) => join(directory, name));
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? [] : null;
  }
}

/** A native session file's commands, with those of the Claude subagents whose transcripts sit beside it. A file that
 * cannot be read as a regular file gives an `unavailable` record: its commands are unknown, which is not none. */
export async function readModelCommands(
  provider: "claude" | "codex",
  path: string,
): Promise<ModelCommandsRecord> {
  const tally = usageTally();
  const main = await readFileCommands(provider, path, tally, true);
  if (!main)
    return { provider, sessionPath: path, commands: [], unavailable: true };
  const commands = [...main.commands];
  let partial = main.partial;
  const subagents = provider === "claude" ? await subagentFiles(path) : [];
  if (!subagents) partial = true;
  // One file at a time: a run can leave many transcripts, and each is a stream.
  const reads = await (subagents ?? []).reduce(
    async (done, file) => {
      const finished = await done;
      finished.push(await readFileCommands(provider, file, tally, false));
      return finished;
    },
    Promise.resolve([] as Awaited<ReturnType<typeof readFileCommands>>[]),
  );
  for (const read of reads) {
    if (!read) partial = true;
    else {
      commands.push(...read.commands);
      partial ||= read.partial;
    }
  }
  // A session read only in part undercounts, so it reports no usage at all.
  const usage = partial ? undefined : tally.result();
  return {
    provider,
    sessionPath: path,
    commands,
    ...(usage ? { usage } : {}),
    ...(partial ? { partial: true } : {}),
  };
}

/** Whether a command failed: the error flag, or an exit code other than zero. */
export const commandFailed = (entry: ModelCommand) =>
  entry.error === true || (entry.exitCode ?? 0) !== 0;
