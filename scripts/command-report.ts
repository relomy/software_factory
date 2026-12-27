// Which shell commands of factory runs are slow, which tool calls are costly, which errors repeat and where run
// time goes by phase (docs/command-report.md). Run by hand on the factory's Mac; it only reads the run folders, prints a summary
// and, with `--html`, writes the time-by-phase page.
//   node scripts/command-report.ts --since YYYY-MM-DD [--until YYYY-MM-DD] [--repo owner/name] [--top N]
//     [--diagnostics <directory>] [--html <file>]
// Both days are included, in UTC. The same number of days before `--since` is printed beside them.
import { writeFile } from "node:fs/promises";
import { writesInside } from "./command-report/output-path.ts";

import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_WEIGHTS } from "./run-report.ts";
import {
  readEvidence,
  type Call,
  type Evidence,
} from "./command-report/evidence.ts";
import type { ChainKind } from "./command-report/command-names.ts";
import { mask } from "./command-report/mask.ts";
import { renderReport } from "./command-report/render.ts";
import { renderHtml } from "./command-report/html.ts";
import { phaseTimes, type OperationPhases } from "./command-report/phases.ts";

export { renderHtml, renderReport };

export const DEFAULT_DIAGNOSTICS =
  "/Users/factory/.local/share/software-factory/coordinator/diagnostics";
const DEFAULT_TOP = 15;
const DAY = 86_400_000;
const UNKNOWN_REPOSITORY = "not recorded";

export interface Options {
  diagnostics: string;
  since: string;
  until: string;
  repo?: string;
  top?: number;
  /** Where to write the time-by-phase page. */
  html?: string;
}

export interface CommandRow {
  name: string;
  times: number;
  previousTimes: number;
  /** `null` when no call of the command has a recorded time. */
  medianSeconds: number | null;
  slowestSeconds: number | null;
  totalSeconds: number | null;
  previousTotalSeconds: number | null;
  /** Estimated weighted tokens. */
  tokens: number;
  failed: number;
  /** The exit status was hidden, or there is no result. */
  unknown: number;
  /** Calls with no recorded time, left out of the times. */
  untimed: number;
}

export interface TokenRow {
  repo: string;
  name: string;
  calls: number;
  previousCalls: number;
  tokens: number;
  previousTokens: number;
}

export interface ErrorRow {
  name: string;
  count: number;
  previousCount: number;
  /** The repository it came from most often, with the count there. */
  repo: string;
  repoCount: number;
}

export interface Totals {
  coverage: {
    runs: number;
    runsWithoutSummary: number;
    unreadableFiles: number;
    unreadableLines: number;
    codexSessions: number;
  };
  toolCalls: number;
  shellCalls: number;
  shellSeconds: number;
  untimed: number;
  failed: number;
  unknown: number;
  /** Failed calls none of the known errors describes. */
  unnamedFailures: number;
  tokens: number;
  chains: { kind: ChainKind; calls: number; seconds: number }[];
}

export interface Report {
  range: { since: string; until: string };
  previous: {
    since: string;
    until: string;
    evidence: "full" | "partial" | "none";
  };
  repo?: string;
  phases: OperationPhases[];
  current: Totals;
  before: Totals;
  repositories: { name: string; commands: CommandRow[]; omitted: number }[];
  costliest: TokenRow[];
  errors: ErrorRow[];
  top: number;
}

const CHAIN_KINDS: ChainKind[] = [
  "one real command",
  "chain of quick commands",
  "chain with one slow command",
  "chain with two or more slow commands",
];

const sum = (values: number[]) =>
  values.reduce((total, value) => total + value, 0);
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayText = (time: number) => new Date(time).toISOString().slice(0, 10);

const commandName = (call: Call) => mask(call.shape?.name ?? "");

/** A tool's name comes from the model, so only a plain one is printed. */
function callName(call: Call): string {
  if (call.shape) return mask(call.shape.tokenName);
  if (call.tool === "Read") return call.image ? "Read (image)" : "Read (text)";
  return /^[A-Z][A-Za-z_]{1,39}$/u.test(call.tool)
    ? mask(call.tool)
    : "unknown tool";
}

interface Selected {
  runs: Evidence["runs"];
  calls: Call[];
  totals: Totals;
}

function select(
  evidence: Evidence,
  from: number,
  to: number,
  repo: string | undefined,
): Selected {
  const repository = (folder: string) =>
    evidence.repositories.get(folder) ?? UNKNOWN_REPOSITORY;
  const wanted = (folder: string) =>
    repo === undefined ||
    repository(folder).toLowerCase() === repo.toLowerCase();
  const inRange = (at: number) => at >= from && at < to;
  const runs = evidence.runs.filter(
    (run) => inRange(run.at) && wanted(run.folder),
  );
  const calls = evidence.calls.filter(
    (call) => inRange(call.at) && wanted(call.folder),
  );
  const shell = calls.filter((call) => call.shape);
  const seconds = (of: Call[]) => sum(of.map((call) => call.seconds ?? 0));
  return {
    runs,
    calls,
    totals: {
      coverage: {
        runs: runs.length,
        runsWithoutSummary: runs.filter((run) => !run.hasSummary).length,
        // A file with no readable date could belong to any period, so it counts in each.
        unreadableFiles: evidence.unreadableFiles.filter(
          ({ at, folder }) =>
            (Number.isNaN(at) || inRange(at)) && wanted(folder),
        ).length,
        unreadableLines: evidence.badLines,
        codexSessions: sum(runs.map((run) => run.codexSessions)),
      },
      toolCalls: calls.length,
      shellCalls: shell.length,
      shellSeconds: seconds(shell),
      untimed: shell.filter(
        (call) => call.seconds === undefined || call.background,
      ).length,
      failed: shell.filter(isFailed).length,
      unknown: shell.filter(isUnknown).length,
      unnamedFailures: calls.filter(
        (call) => call.failed && !call.errors.length,
      ).length,
      tokens: sum(calls.map((call) => call.tokens)),
      chains: CHAIN_KINDS.map((kind) => {
        const of = shell.filter((call) => call.shape?.kind === kind);
        return { kind, calls: of.length, seconds: seconds(of) };
      }),
    },
  };
}

const isUnknown = (call: Call) =>
  !call.answered || call.background || call.shape?.statusHidden === true;
const isFailed = (call: Call) => !isUnknown(call) && call.failed;

function grouped<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

function median(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.slice(
    Math.floor((sorted.length - 1) / 2),
    Math.floor(sorted.length / 2) + 1,
  );
  return middle.length ? sum(middle) / middle.length : null;
}

// A background call returns as soon as it starts, so its time says nothing about the command.
const timesOf = (calls: Call[]) =>
  calls.flatMap((call) =>
    call.seconds === undefined || call.background ? [] : [call.seconds],
  );

function commandRows(current: Call[], before: Call[]): CommandRow[] {
  const earlier = grouped(
    before.filter((call) => commandName(call)),
    commandName,
  );
  return [
    ...grouped(
      current.filter((call) => commandName(call)),
      commandName,
    ),
  ]
    .map(([name, calls]) => {
      const times = timesOf(calls);
      const previous = earlier.get(name) ?? [];
      const previousTimes = timesOf(previous);
      return {
        name,
        times: calls.length,
        previousTimes: previous.length,
        medianSeconds: median(times),
        slowestSeconds: times.length ? Math.max(...times) : null,
        totalSeconds: times.length ? sum(times) : null,
        previousTotalSeconds: previousTimes.length ? sum(previousTimes) : null,
        tokens: sum(calls.map((call) => call.tokens)),
        failed: calls.filter(isFailed).length,
        unknown: calls.filter(isUnknown).length,
        untimed: calls.length - times.length,
      };
    })
    .sort(
      (a, b) =>
        (b.totalSeconds ?? 0) - (a.totalSeconds ?? 0) ||
        b.times - a.times ||
        a.name.localeCompare(b.name),
    );
}

function tokenRows(
  evidence: Evidence,
  current: Call[],
  before: Call[],
): TokenRow[] {
  const key = (call: Call) =>
    JSON.stringify([
      evidence.repositories.get(call.folder) ?? UNKNOWN_REPOSITORY,
      callName(call),
    ]);
  const earlier = grouped(before, key);
  const tokens = (calls: Call[]) => sum(calls.map((call) => call.tokens));
  return [...grouped(current, key)]
    .map(([group, calls]) => {
      const [first] = calls;
      const previous = earlier.get(group) ?? [];
      return {
        repo: first
          ? (evidence.repositories.get(first.folder) ?? UNKNOWN_REPOSITORY)
          : UNKNOWN_REPOSITORY,
        name: first ? callName(first) : "",
        calls: calls.length,
        previousCalls: previous.length,
        tokens: tokens(calls),
        previousTokens: tokens(previous),
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
}

function errorRows(
  evidence: Evidence,
  current: Call[],
  before: Call[],
): ErrorRow[] {
  const named = (calls: Call[]) =>
    grouped(
      calls.flatMap((call) => call.errors.map((error) => ({ error, call }))),
      ({ error }) => error,
    );
  const earlier = named(before);
  const now = named(current);
  return [...new Set([...now.keys(), ...earlier.keys()])]
    .map((name) => {
      const found = now.get(name) ?? [];
      const [topRepository] = [
        ...grouped(
          found,
          ({ call }) =>
            evidence.repositories.get(call.folder) ?? UNKNOWN_REPOSITORY,
        ),
      ].sort((a, b) => b[1].length - a[1].length);
      return {
        name,
        count: found.length,
        previousCount: earlier.get(name)?.length ?? 0,
        repo: mask(topRepository?.[0] ?? "not in this period"),
        repoCount: topRepository?.[1].length ?? 0,
      };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export async function buildReport(options: Options): Promise<Report> {
  const from = dayNumber(options.since);
  const to = dayNumber(options.until) + DAY;
  const previousFrom = from - (to - from);
  const evidence = await readEvidence(options.diagnostics, {
    since: previousFrom,
    weights: DEFAULT_WEIGHTS,
  });
  const current = select(evidence, from, to, options.repo);
  const before = select(evidence, previousFrom, from, options.repo);
  const top = options.top ?? DEFAULT_TOP;
  const earliest = evidence.runs.reduce(
    (first, run) => Math.min(first, run.at),
    Infinity,
  );
  // Of the repository asked for, when one is.
  const anyBefore = before.totals.coverage.runs > 0;
  const repository = (call: Call) =>
    evidence.repositories.get(call.folder) ?? UNKNOWN_REPOSITORY;
  const earlier = grouped(before.calls, repository);
  return {
    range: { since: options.since, until: options.until },
    previous: {
      since: dayText(previousFrom),
      until: dayText(from - DAY),
      // Evidence starts with the oldest run kept; a first run later than the period's first day leaves a gap.
      evidence: !anyBefore
        ? "none"
        : earliest >= previousFrom + DAY
          ? "partial"
          : "full",
    },
    ...(options.repo ? { repo: mask(options.repo) } : {}),
    phases: phaseTimes(current.runs, before.runs),
    current: current.totals,
    before: before.totals,
    repositories: [...grouped(current.calls, repository)]
      .map(([name, calls]) => {
        const rows = commandRows(calls, earlier.get(name) ?? []);
        return {
          name: mask(name),
          commands: rows,
          omitted: Math.max(0, rows.length - top),
        };
      })
      .filter(({ commands }) => commands.length)
      .sort((a, b) => a.name.localeCompare(b.name)),
    costliest: tokenRows(evidence, current.calls, before.calls),
    errors: errorRows(evidence, current.calls, before.calls),
    top,
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function parseArguments(argv: string[], today: string): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      since: { type: "string" },
      until: { type: "string" },
      repo: { type: "string" },
      top: { type: "string" },
      diagnostics: { type: "string" },
      html: { type: "string" },
    },
  });
  const {
    since,
    until = today,
    repo,
    top,
    diagnostics = DEFAULT_DIAGNOSTICS,
    html,
  } = values;
  if (since === undefined) throw new Error("--since YYYY-MM-DD is required");
  for (const day of [since, until])
    // `2026-02-30` parses as a day in March.
    if (
      !DATE.test(day) ||
      Number.isNaN(dayNumber(day)) ||
      dayText(dayNumber(day)) !== day
    )
      throw new Error("Days are given as YYYY-MM-DD");
  if (dayNumber(until) < dayNumber(since))
    throw new Error("--until is before --since");
  if (top !== undefined && !/^[1-9]\d*$/u.test(top))
    throw new Error("--top is a positive number");
  // The run folders are only read.
  if (html !== undefined && writesInside(diagnostics, html))
    throw new Error("--html is a file outside the diagnostics folder");
  return {
    diagnostics,
    since,
    until,
    ...(repo === undefined ? {} : { repo }),
    ...(top === undefined ? {} : { top: Number(top) }),
    ...(html === undefined ? {} : { html }),
  };
}

/** Writes the page when one is asked for, and returns the printed summary. */
export async function runCommandReport(options: Options): Promise<string> {
  const report = await buildReport(options);
  if (options.html !== undefined)
    await writeFile(options.html, renderHtml(report));
  return renderReport(report);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const options = parseArguments(process.argv.slice(2), dayText(Date.now()));
  process.stdout.write(await runCommandReport(options));
}
