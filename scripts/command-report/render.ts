// The command report as Markdown. Every figure has its count beside it; token figures are estimates.
import type { CommandRow, Report, Totals } from "../command-report.ts";
import {
  hasEarlier,
  OPERATION_TITLES,
  PART_LABELS,
  PARTS,
  PHASE_LABELS,
  PHASES,
  type OperationPhases,
  phaseSeconds,
  type Part,
  type PhasePeriod,
} from "./phases.ts";

export function duration(seconds: number | null): string {
  if (seconds === null) return "not recorded";
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  return seconds < 3600
    ? `${(seconds / 60).toFixed(1)} min`
    : `${(seconds / 3600).toFixed(2)} h`;
}

/** A share of run time, to a tenth of a percent. */
export const share = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "not recorded";

const count = (value: number) => value.toLocaleString("en-US");

const tokens = (value: number) =>
  value < 1e6 ? `${(value / 1e3).toFixed(0)}k` : `${(value / 1e6).toFixed(1)}M`;

const percent = (part: number, whole: number) =>
  whole ? `${Math.round((100 * part) / whole)}%` : "not recorded";

const cell = (text: string) => text.replaceAll("|", "\\|");

const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows]
    .map((row) => `| ${row.map(cell).join(" | ")} |`)
    .join("\n");

const EVIDENCE = {
  full: "",
  partial:
    " The previous period has only partial evidence: the oldest run kept is later than its first day.",
  none: " The previous period has no evidence: no run of it is kept.",
};

function coverage(
  label: string,
  { coverage: c, toolCalls, shellCalls }: Totals,
) {
  return `${label}: ${count(c.runs)} runs, ${count(toolCalls)} tool calls (${count(shellCalls)} shell). Not read: ${count(c.unreadableFiles)} files. Runs with no summary (repository not recorded): ${count(c.runsWithoutSummary)}.`;
}

function phaseTable(one: OperationPhases, recorded: boolean) {
  const { operation, current, before } = one;
  const earlier = hasEarlier(one, recorded);
  const inside = (part: Part, seconds: (period: PhasePeriod) => number) =>
    `${share(seconds(current), current.seconds)} (${earlier ? share(seconds(before), before.seconds) : "not recorded"})`;
  const line = (
    label: string,
    total: (period: PhasePeriod) => number | "none" | "not recorded",
    part: ((period: PhasePeriod, part: Part) => number) | undefined,
  ) => {
    const figures = (period: PhasePeriod) => {
      const seconds = total(period);
      return typeof seconds === "number"
        ? [duration(seconds), share(seconds, period.seconds)]
        : [seconds, seconds];
    };
    const split = typeof total(current) === "number";
    return [
      label,
      ...figures(current),
      ...(earlier ? figures(before) : ["not recorded", "not recorded"]),
      ...PARTS.map((name) => {
        if (!part) return "not split";
        return split
          ? inside(name, (period) => part(period, name))
          : String(total(current));
      }),
    ];
  };
  return table(
    [
      "phase",
      "time",
      "share",
      "previous time",
      "previous share",
      ...PARTS.map((part) => PART_LABELS[part].toLowerCase()),
    ],
    [
      ...PHASES.map((phase) =>
        line(
          PHASE_LABELS[phase],
          (period) => phaseSeconds(operation, period, phase),
          phase === "unknown"
            ? undefined
            : (period, part) => period.phases[phase][part],
        ),
      ),
      line(
        "All run time",
        (period) => period.seconds,
        (period, part) =>
          PHASES.reduce((sum, phase) => sum + period.phases[phase][part], 0),
      ),
    ],
  );
}

function phaseSections({ phases, previous }: Report): string {
  const recorded = previous.evidence !== "none";
  return [
    "## Time by phase",
    "Run time from each run's start to its end. The last three columns are shares of all run time, the previous period's in brackets; they and unknown add up to it. Where a period has unknown time, its named phases may be too low by up to that much.",
    ...phases.flatMap((one) => {
      const { current, before } = one;
      const title = `### ${OPERATION_TITLES[one.operation]}`;
      const left = `Left out, no recorded end: ${count(current.unended)} (previous ${recorded ? count(before.unended) : "not recorded"}).`;
      if (!current.runs)
        return [title, `not recorded${current.unended ? `. ${left}` : ""}`];
      return [
        title,
        `${count(current.runs)} runs (previous ${recorded ? count(before.runs) : "not recorded"}). ${left} Runs with a record missing, whose unplaced time is unknown: ${count(current.incomplete)} (previous ${recorded ? count(before.incomplete) : "not recorded"}).`,
        phaseTable(one, recorded),
      ];
    }),
  ].join("\n\n");
}

function summary({ current, before, previous: period }: Report): string {
  const recorded = period.evidence !== "none";
  const earlier = (text: string) => (recorded ? text : "not recorded");
  const chains = current.chains.map(({ kind, calls, seconds }, index) => {
    const previous = before.chains[index];
    return [
      kind,
      `${count(calls)} (${percent(calls, current.shellCalls)})`,
      `${duration(seconds)} (${percent(seconds, current.shellSeconds)})`,
      earlier(
        `${count(previous?.calls ?? 0)} (${percent(previous?.calls ?? 0, before.shellCalls)})`,
      ),
      earlier(
        `${duration(previous?.seconds ?? 0)} (${percent(previous?.seconds ?? 0, before.shellSeconds)})`,
      ),
    ];
  });
  const combination = current.chains.at(-1);
  return [
    "## Shell time",
    `${duration(current.shellSeconds)} in ${count(current.shellCalls)} calls (previous: ${earlier(`${duration(before.shellSeconds)} in ${count(before.shellCalls)}`)}). No time recorded for ${count(current.untimed)} calls (previous ${earlier(count(before.untimed))}).`,
    `Combinations (two or more slow commands, whose time is not split): ${percent(combination?.seconds ?? 0, current.shellSeconds)} of shell time, ${count(combination?.calls ?? 0)} calls.`,
    `Known failures: ${count(current.failed)} calls (previous ${earlier(count(before.failed))}). Result unknown: ${count(current.unknown)} calls (previous ${earlier(count(before.unknown))}).`,
    table(
      ["command line", "calls", "time", "previous calls", "previous time"],
      chains,
    ),
  ].join("\n\n");
}

// A command the previous period did not run is not one whose time is missing.
const previousTime = (row: CommandRow) =>
  row.previousTimes ? duration(row.previousTotalSeconds) : "not run";

const commandRow = (recorded: boolean) => (row: CommandRow) => [
  `\`${row.name}\``,
  `${count(row.times)} (${recorded ? count(row.previousTimes) : "not recorded"})`,
  duration(row.medianSeconds),
  duration(row.slowestSeconds),
  `${duration(row.totalSeconds)} (${recorded ? previousTime(row) : "not recorded"})`,
  tokens(row.tokens),
  `${count(row.failed)} / ${count(row.unknown)}`,
];

function repositories({ repositories: all, top, previous }: Report): string {
  const row = commandRow(previous.evidence !== "none");
  return [
    "## Slowest shell commands",
    "Ordered by total time. Figures in brackets are the previous period's. A chain with one slow command counts for that command; chains of quick commands are only in the table above.",
    ...all.flatMap(({ name, commands, omitted }) => [
      `### ${name}`,
      table(
        [
          "command",
          "times run",
          "median",
          "slowest",
          "total time",
          "tokens (estimate)",
          "failed / result unknown",
        ],
        commands.slice(0, top).map(row),
      ),
      ...(omitted
        ? [`${count(omitted)} more commands not shown (--top).`]
        : []),
    ]),
  ].join("\n\n");
}

function costliest({ costliest: rows, top, current }: Report): string {
  return [
    "## Costliest tool calls (estimated weighted tokens)",
    `All calls: ${tokens(current.tokens)} estimated, ${count(current.toolCalls)} calls.`,
    table(
      [
        "repository",
        "call",
        "calls",
        "tokens (estimate)",
        "previous calls",
        "previous tokens (estimate)",
      ],
      rows
        .slice(0, top)
        .map((row) => [
          row.repo,
          `\`${row.name}\``,
          count(row.calls),
          tokens(row.tokens),
          count(row.previousCalls),
          tokens(row.previousTokens),
        ]),
    ),
  ].join("\n\n");
}

function errors({ errors: rows, top, current }: Report): string {
  return [
    "## Most repeated errors",
    `Counted once per call, from a fixed list of known messages. Failed calls that none of them describes: ${count(current.unnamedFailures)}.`,
    table(
      ["error", "calls", "previous calls", "most often in (calls)"],
      rows
        .slice(0, top)
        .map((row) => [
          row.name,
          count(row.count),
          count(row.previousCount),
          `${row.repo} (${count(row.repoCount)})`,
        ]),
    ),
  ].join("\n\n");
}

export function renderReport(report: Report): string {
  const { range, previous, repo, current, before } = report;
  const codex = current.coverage.codexSessions;
  return `${[
    `# Factory commands, ${range.since} to ${range.until} (UTC)${repo ? `, ${repo}` : ""}`,
    `Previous period: ${previous.since} to ${previous.until}.${EVIDENCE[previous.evidence]}`,
    [
      coverage("This period", current),
      coverage("Previous", before),
      ...(before.coverage.runsWithoutSummary
        ? [
            "Some previous runs have no recorded repository, so each repository's previous figures are too low.",
          ]
        : []),
      `Codex sessions are not covered (${count(codex)} in this period). Unreadable transcript lines, all periods read: ${count(current.coverage.unreadableLines)}.`,
    ].join("\n"),
    phaseSections(report),
    summary(report),
    repositories(report),
    costliest(report),
    errors(report),
    "## What this cannot tell",
    [
      "- Token figures are estimates: characters / 2.45, plus re-reading by later requests in the same session. Compaction and unattributed usage are not modelled.",
      "- A time is from the model's request to the result, one for a whole command line; time inside a chain or a script is not split.",
      "- Result unknown means the exit status was piped away or replaced by a later command, the command ran in the background, or no result was saved. It is neither a pass nor a failure.",
      "- Coordinator checks, setup commands and time the model spent thinking are not shell calls and are not in the shell tables; time by phase counts them.",
      "- Command names are built from known words, so two commands that differ only in their arguments share a row.",
    ].join("\n"),
  ].join("\n\n")}\n`;
}
