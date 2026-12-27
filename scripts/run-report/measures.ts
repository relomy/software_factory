import type { RunRecord } from "../../coordinator/run-record.ts";
import {
  SIZE_RULE,
  pullRequestUrl,
  type PullRequestRef,
} from "./pull-request-sizes.ts";

// The run report's two measures that show a change over time (#1454), the cache writes per peak context of each day and
// the cost and time of each change size, with the median the rest of the report shares.

export const NOT_RECORDED = "not recorded";

/** The median of the runs that recorded a value, and how many recorded none. */
export interface Median {
  median: number | "not-recorded";
  missing: number;
}

/** One operation's runs of one day: cache-write tokens divided by peak context. */
export interface CacheDay {
  day: string;
  operation: string;
  runs: number;
  ratio: Median;
}

const SIZE_BANDS = [
  "under 150",
  "150 to 499",
  "500 or more",
  NOT_RECORDED,
] as const;
type SizeBand = (typeof SIZE_BANDS)[number];

const bandOfLines = (lines: number | undefined): SizeBand => {
  if (lines === undefined) return NOT_RECORDED;
  if (lines < 150) return "under 150";
  return lines < 500 ? "150 to 499" : "500 or more";
};

/** One operation's completed runs whose pull request is in one band of changed lines. */
export interface SizeRow {
  operation: string;
  band: SizeBand;
  runs: number;
  tokens: Median;
  runSeconds: Median;
  phaseSeconds: Median;
}

/** A token usage as the report's weighted tokens. */
type Weigh = (
  usage: Exclude<RunRecord["cost"]["run"], "not-reported">,
) => number;

/** The changed lines of the pull requests by URL; one that cannot be read has no entry. */
export type ReadSizes = (pullRequests: PullRequestRef[]) => Map<string, number>;

// `values` holds one entry per run: null or undefined where the run recorded none, as the times of a record written before
// they were kept (#1072).
export function medianOf(values: (number | null | undefined)[]): Median {
  const known = values
    .filter((value) => typeof value === "number")
    .sort((a, b) => a - b);
  // The one or two middle values.
  const middle = known.slice(
    Math.ceil(known.length / 2) - 1,
    Math.floor(known.length / 2) + 1,
  );
  return {
    median: known.length
      ? middle.reduce((sum, value) => sum + value, 0) / middle.length
      : "not-recorded",
    missing: values.length - known.length,
  };
}

// Whether a model phase of the run reported no tokens, so that the run's sum is too low. The checks run no model.
const lacksTokens = (record: RunRecord) =>
  record.phases.some(
    (phase) =>
      phase.name !== "checks" &&
      !record.cost.phases.some(
        (cost) =>
          cost.name === phase.name &&
          cost.attempt === phase.attempt &&
          cost.tokens !== "not-reported",
      ),
  );

// Cache writes per peak context. A run with no cache writes has no figure for them: Codex keeps none (coordinator/README.md
// "Run record"), and a Claude run that reached the model writes some.
function cacheRatio(record: RunRecord): number | null {
  const run = record.cost.run;
  return run === "not-reported" ||
    lacksTokens(record) ||
    !run.peakContext ||
    !run.cacheWrite
    ? null
    : run.cacheWrite / run.peakContext;
}

// A run's weighted tokens, or null when it has none or only some.
function runTokens(record: RunRecord, weigh: Weigh): number | null {
  const run = record.cost.run;
  return run === "not-reported" || lacksTokens(record) ? null : weigh(run);
}

// The sum of the phases' seconds, or null when a phase has none.
function phaseTime({ phases }: RunRecord): number | null {
  const known = phases
    .map((phase) => phase.seconds)
    .filter((seconds) => typeof seconds === "number");
  return phases.length === 0 || known.length < phases.length
    ? null
    : known.reduce((sum, seconds) => sum + seconds, 0);
}

export interface DatedRun {
  day: string;
  record: RunRecord;
  pullRequest: PullRequestRef | null;
}

const groupBy = <Item>(items: Item[], keyOf: (item: Item) => string) => {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
};

const operationOf = ({ record }: DatedRun) => record.operation ?? "unknown";

export const cacheByDay = (runs: DatedRun[]): CacheDay[] =>
  groupBy(runs, (run) => run.day).flatMap(([day, ofDay]) =>
    groupBy(ofDay, operationOf).map(([operation, group]) => ({
      day,
      operation,
      runs: group.length,
      ratio: medianOf(group.map(({ record }) => cacheRatio(record))),
    })),
  );

// Completed runs only: a run that stopped early is cheap for any size. An Explore run opens no pull request.
export function sizeRows(
  runs: DatedRun[],
  weigh: Weigh,
  readSizes: ReadSizes,
): SizeRow[] {
  const sized = runs.filter(
    ({ record }) =>
      record.stopCategory === "completed" && record.operation !== "explore",
  );
  const asked = new Map(
    sized.flatMap(({ pullRequest }) =>
      pullRequest ? [[pullRequestUrl(pullRequest), pullRequest]] : [],
    ),
  );
  const sizes = readSizes([...asked.values()]);
  const bandOf = ({ pullRequest }: DatedRun) =>
    bandOfLines(
      pullRequest ? sizes.get(pullRequestUrl(pullRequest)) : undefined,
    );
  return groupBy(sized, operationOf).flatMap(([operation, ofOperation]) =>
    SIZE_BANDS.flatMap((band): SizeRow[] => {
      const group = ofOperation.filter((run) => bandOf(run) === band);
      if (band === NOT_RECORDED && group.length === 0) return [];
      return [
        {
          operation,
          band,
          runs: group.length,
          tokens: medianOf(group.map(({ record }) => runTokens(record, weigh))),
          runSeconds: medianOf(group.map(({ record }) => record.runSeconds)),
          phaseSeconds: medianOf(group.map(({ record }) => phaseTime(record))),
        },
      ];
    }),
  );
}

// A median with the number of runs behind it.
const counted = ({ median, missing }: Median, runs: number) =>
  median === "not-recorded"
    ? `${NOT_RECORDED} (0)`
    : `${Math.round(median)} (${runs - missing})`;

function cacheCell(entry: CacheDay | undefined) {
  if (!entry) return "no runs";
  const { median, missing } = entry.ratio;
  if (median === "not-recorded") return `${NOT_RECORDED} (0 of ${entry.runs})`;
  const rest = missing ? `, ${missing} ${NOT_RECORDED}` : "";
  return `${median.toFixed(2)} (${entry.runs - missing})${rest}`;
}

function cacheLines(cache: CacheDay[]) {
  const operations = [...new Set(cache.map((entry) => entry.operation))].sort(
    (a, b) => a.localeCompare(b),
  );
  if (operations.length === 0) return ["- no runs"];
  return [
    `| Day | ${operations.join(" | ")} |`,
    `| --- |${" --- |".repeat(operations.length)}`,
    ...groupBy(cache, (entry) => entry.day).map(
      ([day, entries]) =>
        `| ${day} | ${operations.map((operation) => cacheCell(entries.find((entry) => entry.operation === operation))).join(" | ")} |`,
    ),
  ];
}

const sizeLine = (row: SizeRow) =>
  `| ${[
    row.operation,
    row.band,
    row.runs,
    ...[row.tokens, row.runSeconds, row.phaseSeconds].map((median) =>
      counted(median, row.runs),
    ),
  ].join(" | ")} |`;

/** Both measures' sections of the report, each with what it counts. */
export function measureLines(cache: CacheDay[], sizes: SizeRow[]): string[] {
  return [
    "",
    "Cache-write tokens divided by peak context: the median of each day's runs (runs with a value in brackets). A rise means more context was written to the prompt cache again. A run with no usage or only some, or no peak context or cache writes (Codex keeps no figure), is not recorded.",
    "",
    ...cacheLines(cache),
    "",
    `Completed runs by the changed lines of their pull request: additions plus deletions as the pull request is now, leaving out ${SIZE_RULE}. Explore runs open none and are left out. Each median has its number of runs in brackets. Run time is the run's own; phase time is the sum of its phases' seconds, which older records also have.`,
    "",
    "| Operation | Changed lines | Runs | Median weighted tokens | Median run time (s) | Median phase time (s) |",
    "| --- | --- | --- | --- | --- | --- |",
    ...sizes.map(sizeLine),
  ];
}
