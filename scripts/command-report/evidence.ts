// Reads the coordinator's run folders under `diagnostics/`, and nothing else: no symbolic link is followed, and every
// file is opened read-only. Three writers' formats are read:
//   - `coordinator-lifecycle.jsonl`: `run-started` and `run-ended` events with `runId` and `at`
//     (coordinator/process-diagnostics.ts);
//   - `run-summary-<runId>.json`: `operation`, `target.repo` and each phase's `modelCommands[].provider` (coordinator/run-summary.ts);
//   - `claude-sessions/**/*.jsonl`: Claude's native transcript, read for the fields coordinator/model-commands.ts reads
//     (`tool_use`, `tool_result`, `message.usage`). Run summaries are not enough: they cut a command at 1,000
//     characters and keep no output or size, so chains, errors and token estimates need the transcripts.
// Run time by phase also reads what ./run-timeline.ts lists.
import { join } from "node:path";
import { commandShape, type CommandShape } from "./command-names.ts";
import { knownErrors } from "./errors.ts";
import { readText, entries, parsed, record, list, string } from "./files.ts";
import { readTimelines, type Timeline } from "./run-timeline.ts";
import type { Weights } from "../run-report.ts";

/** Characters per token: the median measured from context growth over the 2026-12-20 week's requests. */
const CHARS_PER_TOKEN = 2.45;
/** Weighted tokens of an image whose size cannot be read. */
const IMAGE_TOKENS = 1500;

export interface Call {
  at: number;
  folder: string;
  tool: string;
  /** Absent for a tool other than the shell. */
  shape?: CommandShape;
  /** Absent when the transcript has no result for the call. */
  seconds?: number;
  failed: boolean;
  answered: boolean;
  /** The result came back before the command finished. */
  background: boolean;
  image: boolean;
  errors: string[];
  tokens: number;
}

export interface Run {
  folder: string;
  at: number;
  hasSummary: boolean;
  codexSessions: number;
  operation: string;
  /** Absent when the lifecycle file has no `run-ended` for it. */
  end?: number;
  /** What the run's time was spent on, for a run that ended in the days read. */
  timeline?: Timeline;
}

export interface Evidence {
  runs: Run[];
  calls: Call[];
  repositories: Map<string, string>;
  /** Files that could not be read, and transcript lines that were not JSON. */
  unreadableFiles: { at: number; folder: string }[];
  badLines: number;
}

async function transcripts(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await entries(directory)) {
    const path = join(directory, entry.name);
    // A symbolic link is neither a directory nor a file here.
    // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time: a week of transcripts is hundreds of megabytes.
    if (entry.isDirectory()) found.push(...(await transcripts(path)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
  }
  return found;
}

/** A PNG's pixels over 750, after the model's own downscaling to 1568 pixels on the long side. */
function imageTokens(data: string): number {
  const head = Buffer.from(data.slice(0, 64), "base64");
  if (head.length < 24 || head.toString("latin1", 1, 4) !== "PNG")
    return IMAGE_TOKENS;
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  const scale = Math.min(1, 1568 / Math.max(width, height, 1));
  return Math.round((width * height * scale * scale) / 750);
}

function measure(content: unknown) {
  if (typeof content === "string") return { text: content, imageTokens: 0 };
  let images = 0;
  const texts: string[] = [];
  for (const part of list(content).map(record)) {
    if (part.type === "image")
      images += imageTokens(string(record(part.source).data));
    else texts.push(string(part.text) || JSON.stringify(part));
  }
  return { text: texts.join("\n"), imageTokens: images };
}

interface Pending {
  call: Call;
  command: string;
  inputTokens: number;
  resultTokens: number;
  /** How many model requests the session had made when it made the call. */
  request: number;
}

/** One session file, fed a line at a time. */
function sessionReader(folder: string, seen: Set<string>) {
  const calls = new Map<string, Pending>();
  const requests = new Set<string>();
  /** When each request was first made, by its message ID. */
  const requestedAt = new Map<string, number>();
  const toolUse = (block: Record<string, unknown>, at: number) => {
    const id = string(block.id);
    // A resumed session repeats earlier records: a call counts once, by its ID.
    if (!id || seen.has(id) || !Number.isFinite(at)) return;
    seen.add(id);
    const tool = string(block.name);
    const input = record(block.input);
    const command = tool === "Bash" ? string(input.command) : "";
    calls.set(id, {
      command,
      inputTokens: JSON.stringify(input).length / CHARS_PER_TOKEN,
      resultTokens: 0,
      request: requests.size,
      call: {
        at,
        folder,
        tool,
        ...(command ? { shape: commandShape(command) } : {}),
        failed: false,
        answered: false,
        background: input.run_in_background === true,
        image: false,
        errors: [],
        tokens: 0,
      },
    });
  };
  const toolResult = (block: Record<string, unknown>, at: number) => {
    const pending = calls.get(string(block.tool_use_id));
    if (!pending || pending.call.answered) return;
    const { call } = pending;
    const { text, imageTokens: images } = measure(block.content);
    pending.resultTokens = text.length / CHARS_PER_TOKEN + images;
    call.answered = true;
    call.image = images > 0;
    call.failed = block.is_error === true;
    if (Number.isFinite(at)) call.seconds = Math.max(0, at - call.at) / 1000;
    call.errors = knownErrors({
      tool: call.tool,
      output: text,
      isError: call.failed,
      programs: call.shape?.programs ?? new Set(),
    });
  };
  return {
    push(line: Record<string, unknown>) {
      const message = record(line.message);
      const at = Date.parse(string(line.timestamp));
      const usage = record(message.usage);
      const used = Object.values(usage).some(
        (value) => typeof value === "number" && value > 0,
      );
      if (line.type === "assistant" && used) {
        const id = string(message.id);
        requests.add(id);
        if (!requestedAt.has(id)) requestedAt.set(id, at);
      }
      for (const block of list(message.content).map(record))
        if (block.type === "tool_use") toolUse(block, at);
        else if (block.type === "tool_result") toolResult(block, at);
    },
    requestedAt,
    /** The calls with their estimated weighted tokens: written once as output, then, when any later request read
     * them, once to the cache and read from it by each request after that. */
    finish(weights: Weights): Call[] {
      return [...calls.values()].map(
        ({ call, inputTokens, resultTokens, request }) => {
          const later = requests.size - request;
          const size = inputTokens + resultTokens;
          call.tokens =
            inputTokens * weights.output +
            (later > 0
              ? size * (weights.cacheWrite + weights.cacheRead * (later - 1))
              : 0);
          return call;
        },
      );
    },
  };
}

// A run folder's name starts with its operation's prefix, for a run that left no summary.
const FOLDER_PREFIXES: Record<string, string> = {
  github: "implement",
  review: "review",
  explore: "explore",
};

/** The run's start events, each with its end event's time. */
function starts(folder: string, text: string): (Run & { runId: string })[] {
  const events = text
    .split("\n")
    .map((line) =>
      /"run-(?:started|ended)"/u.test(line) ? parsed(line) : undefined,
    )
    .flatMap((event) => (event ? [event] : []));
  const ends = new Map(
    events
      .filter((event) => event.event === "run-ended")
      .map((event) => [string(event.runId), Date.parse(string(event.at))]),
  );
  const runs: (Run & { runId: string })[] = [];
  for (const event of events) {
    if (event.event !== "run-started") continue;
    const runId = string(event.runId);
    const run: Run & { runId: string } = {
      folder,
      runId,
      at: Date.parse(string(event.at)),
      hasSummary: false,
      codexSessions: 0,
      operation:
        Object.entries(FOLDER_PREFIXES).find(([prefix]) =>
          folder.startsWith(`${prefix}-`),
        )?.[1] ?? "other",
    };
    const end = ends.get(runId);
    if (end !== undefined && Number.isFinite(end)) run.end = end;
    runs.push(run);
  }
  return runs;
}

async function readFolder(
  directory: string,
  folder: string,
  { since, weights }: { since: number; weights: Weights },
  seen: Set<string>,
  into: Evidence,
) {
  const names = await entries(directory);
  const unreadable = (at: number) => into.unreadableFiles.push({ at, folder });
  const runs = new Map<string, Run & { runId: string }>();
  if (names.some((entry) => entry.name === "coordinator-lifecycle.jsonl")) {
    const read = await readText(
      join(directory, "coordinator-lifecycle.jsonl"),
      0,
    );
    if (read)
      for (const run of starts(folder, read.text)) runs.set(run.runId, run);
    else unreadable(Number.NaN);
  }
  for (const entry of names) {
    const runId = /^run-summary-(.+)\.json$/u.exec(entry.name)?.[1];
    if (runId === undefined) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time: a week of transcripts is hundreds of megabytes.
    const read = await readText(join(directory, entry.name), 0);
    const summary = read && parsed(read.text);
    if (!summary) {
      unreadable(read?.modified ?? Number.NaN);
      continue;
    }
    const repo = string(record(summary.target).repo);
    if (/^[\w.-]+\/[\w.-]+$/u.test(repo)) into.repositories.set(folder, repo);
    const codex = list(summary.phases)
      .flatMap((phase) => list(record(phase).modelCommands))
      .filter((session) => record(session).provider === "codex").length;
    for (const run of runs.values())
      if (run.runId === runId)
        Object.assign(run, {
          hasSummary: true,
          codexSessions: codex,
          operation: string(summary.operation) || run.operation,
        });
  }
  into.runs.push(...runs.values());
  const requests = names.some(
    (entry) => entry.name === "claude-sessions" && entry.isDirectory(),
  )
    ? await readTranscripts(directory, folder, { since, weights }, seen, into)
    : new Map<string, number>();
  await readTimelines(directory, names, {
    runs: [...runs.values()].filter(({ at }) => at >= since),
    since,
    requests,
  });
}

/** The folder's calls, and when each model request of its own sessions (not a subagent's) was made. */
async function readTranscripts(
  directory: string,
  folder: string,
  { since, weights }: { since: number; weights: Weights },
  seen: Set<string>,
  into: Evidence,
) {
  const requests = new Map<string, number>();
  for (const path of await transcripts(join(directory, "claude-sessions"))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time: a week of transcripts is hundreds of megabytes.
    const read = await readText(path, since);
    if (!read) {
      into.unreadableFiles.push({ at: Number.NaN, folder });
      continue;
    }
    const reader = sessionReader(folder, seen);
    for (const line of read.text.split("\n")) {
      if (!line.includes('"tool_') && !line.includes('"usage"')) continue;
      const value = parsed(line);
      if (value) reader.push(value);
      else into.badLines += 1;
    }
    into.calls.push(...reader.finish(weights));
    if (!path.includes("/subagents/"))
      for (const [id, at] of reader.requestedAt) requests.set(id, at);
  }
  return requests;
}

/** Every run folder directly under `diagnostics`, one file at a time. */
export async function readEvidence(
  diagnostics: string,
  options: { since: number; weights: Weights },
): Promise<Evidence> {
  const evidence: Evidence = {
    runs: [],
    calls: [],
    repositories: new Map(),
    unreadableFiles: [],
    badLines: 0,
  };
  const seen = new Set<string>();
  for (const entry of await entries(diagnostics)) {
    if (!entry.isDirectory()) continue;
    const directory = join(diagnostics, entry.name);
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time: a week of transcripts is hundreds of megabytes.
      await readFolder(directory, entry.name, options, seen, evidence);
    } catch {
      evidence.unreadableFiles.push({ at: Number.NaN, folder: entry.name });
    }
  }
  return evidence;
}
