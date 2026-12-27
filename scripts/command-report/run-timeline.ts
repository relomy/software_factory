// What one run's time was spent on, from records the coordinator saves in the run folder. Nothing is read from
// prompt wording. Three more writers' formats, besides evidence.ts's, as their sources were at commit 58153715:
//   - `<task>-<turn>.stream.jsonl`: one model turn, named by the coordinator
//     (coordinator/sandcastle-runner/agent-stream-log.ts, agent-turns.ts `extraLogPath`), holding Claude's
//     stream-json lines: `assistant` and `user` lines with a `timestamp`, then a `result` with `duration_ms`;
//   - `<task>-setup-<scope>-run-<runId>-...-command-<n>.json`: `scope`, `startedAt`, `finishedAt`
//     (coordinator/sandcastle-runner/diagnostics.ts `writeSetupRecord`);
//   - `check-[baseline-]attempt-<n>-<check>.*`: written as each check ends
//     (coordinator/sandcastle-runner/check-execution.ts), so only its modification time is used.
import type { Dirent } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { commandShape } from "./command-names.ts";
import { list, parsed, readText, record, string } from "./files.ts";

export interface Span {
  from: number;
  to: number;
}

export interface ToolSpan extends Span {
  checks: boolean;
}

export interface TurnSpan extends Span {
  /** The stream file's name between the task and `.stream.jsonl`. */
  name: string;
  tools: ToolSpan[];
}

export interface Timeline {
  turns: TurnSpan[];
  checks: Span[];
  setups: Span[];
  /** Some record is missing or unfinished, so time no record covers cannot be placed. */
  incomplete: boolean;
}

interface TimedRun {
  folder: string;
  runId: string;
  at: number;
  end?: number;
  timeline?: Timeline;
}

// Records are stamped by other processes than the lifecycle file's.
const SLACK = 2000;

const within = (run: TimedRun, time: number) =>
  run.end !== undefined && time >= run.at - SLACK && time <= run.end + SLACK;

interface Segment {
  first: number;
  last: number;
  duration?: number;
  uses: Map<string, { from: number; to?: number; checks: boolean }>;
  requests: Set<string>;
}

const segment = (): Segment => ({
  first: Number.NaN,
  last: Number.NaN,
  uses: new Map(),
  requests: new Set(),
});

function readLine(into: Segment, line: Record<string, unknown>) {
  if (line.type === "result") {
    if (typeof line.duration_ms === "number") into.duration = line.duration_ms;
    return;
  }
  const at = Date.parse(string(line.timestamp));
  if (!Number.isFinite(at)) return;
  if (!Number.isFinite(into.first)) into.first = at;
  into.last = at;
  const message = record(line.message);
  if (line.type === "assistant") into.requests.add(string(message.id));
  for (const block of list(message.content).map(record))
    if (block.type === "tool_use") {
      const command =
        block.name === "Bash" ? string(record(block.input).command) : "";
      into.uses.set(string(block.id), {
        from: at,
        checks: command !== "" && commandShape(command).checks,
      });
    } else if (block.type === "tool_result") {
      const use = into.uses.get(string(block.tool_use_id));
      if (use) use.to = at;
    }
}

/** The parts of a stream file: a new one starts at each `init`, as when a background task wakes the model. */
function segments(transcript: string) {
  const found = [segment()];
  let damaged = false;
  for (const source of transcript.split("\n")) {
    if (!/"(?:timestamp|duration_ms)"|"init"|"stream-cut"/u.test(source))
      continue;
    const line = parsed(source);
    if (!line || line.type === "stream-cut") damaged = true;
    else if (line.type === "system" && line.subtype === "init")
      found.push(segment());
    else {
      const current = found.at(-1);
      if (current) readLine(current, line);
    }
  }
  return {
    segments: found.filter(({ last }) => Number.isFinite(last)),
    damaged,
  };
}

/** A turn's span: `duration_ms` back from its last line, or from its first line when it has no result. */
function spanOf({ first, last, duration, uses }: Segment) {
  const from =
    duration === undefined ? first : Math.min(first, last - duration);
  return {
    from,
    to: last,
    tools: [...uses.values()].map((use) => ({
      from: use.from,
      to: use.to ?? last,
      checks: use.checks,
    })),
  };
}

function addTurns(
  runs: (TimedRun & { timeline: Timeline })[],
  name: string,
  text: string,
  covered: Set<string>,
) {
  const read = segments(text);
  const turns = new Map<Timeline, TurnSpan>();
  for (const part of read.segments) {
    const run = runs.find((one) => within(one, part.last));
    if (!run) continue;
    for (const id of part.requests) covered.add(id);
    if (read.damaged || part.duration === undefined)
      run.timeline.incomplete = true;
    const span = spanOf(part);
    const turn = turns.get(run.timeline);
    if (turn) {
      // Between two parts the model waits, for a background task: that is not its own time.
      if (span.from > turn.to)
        turn.tools.push({ from: turn.to, to: span.from, checks: false });
      turn.from = Math.min(turn.from, span.from);
      turn.to = Math.max(turn.to, span.to);
      turn.tools.push(...span.tools);
    } else {
      turns.set(run.timeline, { name, ...span });
    }
  }
  for (const [timeline, turn] of turns) timeline.turns.push(turn);
  return read.segments.length > 0;
}

/** A stream file with nothing that can be timed, as an unreadable one: its run's record is missing. */
async function markUnread(
  runs: (TimedRun & { timeline: Timeline })[],
  path: string,
) {
  const { mtimeMs } = await lstat(path);
  const run = runs.find((one) => within(one, mtimeMs));
  if (run) run.timeline.incomplete = true;
}

interface Setup extends Span {
  runId: string;
  scope: string;
}

async function readSetup(path: string, scope: string, runId: string) {
  const read = await readText(path, 0);
  const saved = read && parsed(read.text);
  const from = Date.parse(string(saved?.startedAt));
  const to = Date.parse(string(saved?.finishedAt));
  return Number.isFinite(from) && Number.isFinite(to)
    ? { runId, scope, from, to }
    : undefined;
}

/** Each checks attempt runs from the end of the setup before it to the last file it wrote. */
function addChecks(
  run: TimedRun & { timeline: Timeline },
  attempts: number[],
  setups: Setup[],
) {
  let previous = run.at;
  for (const to of attempts
    .filter((time) => within(run, time))
    .sort((a, b) => a - b)) {
    const ready = setups
      .filter(
        (setup) =>
          setup.runId === run.runId &&
          /check|baseline/u.test(setup.scope) &&
          setup.to <= to &&
          setup.to >= previous - SLACK,
      )
      .map((setup) => setup.to);
    if (ready.length)
      run.timeline.checks.push({ from: Math.max(...ready), to });
    else run.timeline.incomplete = true;
    previous = to;
  }
  // A checks setup that no check file follows: the check's records are gone.
  if (
    setups.some(
      (setup) =>
        setup.runId === run.runId &&
        /check|baseline/u.test(setup.scope) &&
        within(run, setup.to) &&
        setup.to > previous + SLACK,
    )
  )
    run.timeline.incomplete = true;
}

const SETUP = /-setup-(.+?)-run-(.+)-pid-\d+-attempt-\d+-command-\d+\.json$/u;
const CHECK = /^(check-(?:baseline-)?attempt-\d+)-/u;
const STREAM = ".stream.jsonl";

/** Gives each run that ended its timeline. `requests` are the transcripts' model requests, by message ID: one that
 * no turn holds means a turn's record is missing. */
export async function readTimelines(
  directory: string,
  names: Dirent[],
  {
    runs: all,
    since,
    requests,
  }: { runs: TimedRun[]; since: number; requests: Map<string, number> },
) {
  const runs: (TimedRun & { timeline: Timeline })[] = [];
  for (const run of all) {
    if (run.end === undefined) continue;
    const timeline: Timeline = {
      turns: [],
      checks: [],
      setups: [],
      incomplete: false,
    };
    runs.push(Object.assign(run, { timeline }));
  }
  if (!runs.length) return;
  const covered = new Set<string>();
  const setups: Setup[] = [];
  const attempts = new Map<string, number>();
  for (const entry of names) {
    if (!entry.isFile()) continue;
    const path = join(directory, entry.name);
    const setup = SETUP.exec(entry.name);
    const check = CHECK.exec(entry.name)?.[1];
    if (setup) {
      const [, scope, runId] = setup;
      if (scope === undefined || runId === undefined) continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time.
      const found = await readSetup(path, scope, runId);
      if (found) setups.push(found);
    } else if (check) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time.
      const { mtimeMs } = await lstat(path);
      attempts.set(check, Math.max(attempts.get(check) ?? 0, mtimeMs));
    } else if (entry.name.endsWith(STREAM)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time: a week of streams is hundreds of megabytes.
      const read = await readText(path, since);
      const timed =
        read &&
        addTurns(
          runs,
          entry.name
            .slice(0, -STREAM.length)
            .replace(`${runs[0]?.folder}-`, ""),
          read.text,
          covered,
        );
      // oxlint-disable-next-line eslint/no-await-in-loop -- One file at a time.
      if (!timed) await markUnread(runs, path);
    }
  }
  for (const run of runs) {
    run.timeline.setups = setups.filter(({ runId }) => runId === run.runId);
    addChecks(run, [...attempts.values()], setups);
    if (
      !run.timeline.turns.length ||
      [...requests].some(([id, at]) => within(run, at) && !covered.has(id))
    )
      run.timeline.incomplete = true;
  }
}
