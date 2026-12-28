import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseRunComment } from "../coordinator/run-comment.ts";
import { RUN_RECORD_MARKER_PREFIX } from "../coordinator/run-record.ts";
import type { RunRecord, RunRecordTokens } from "../coordinator/run-record.ts";
import { isRepositoryName } from "./repository-name.ts";
import {
  NOT_RECORDED,
  cacheByDay,
  measureLines,
  medianOf,
  sizeRows,
  type CacheDay,
  type DatedRun,
  type Median,
  type ReadSizes,
  type SizeRow,
} from "./run-report/measures.ts";
import {
  fetchPullRequestSizes,
  pullRequestUrl,
  type PullRequestRef,
  type RunGh,
} from "./run-report/pull-request-sizes.ts";

export { fetchPullRequestSizes };
export type { ReadSizes, RunGh };

// Where factory time and tokens go, how long requests waited, and what each step catches (#1284, #1072), whether runs
// lost the prompt cache and what a change of a given size costs (#1454). Run on demand: it reads the run records the
// ended-run report comments carry (coordinator/README.md "Run record") and the pull requests' changed files from
// GitHub, keeps nothing, and prints a report.
//   node scripts/run-report.ts --repo owner/name [--repo ...] --since YYYY-MM-DD [--until YYYY-MM-DD]
// Missing data is shown as "not recorded", never zero; the checks phase runs no model, so its tokens are "not
// applicable". Severity is the reviewer's own word (`required` / `optional`), not a must-fix rating.

/** Tokens weighted relative to `input`: an assumed price ratio, not a measured one. */
export const DEFAULT_WEIGHTS = { cacheRead: 0.1, cacheWrite: 2, output: 5 };
export type Weights = typeof DEFAULT_WEIGHTS;

export interface ReportComment {
  repository: string;
  createdAt: string;
  body: string;
}

export interface ReportRange {
  /** First day, `YYYY-MM-DD`, inclusive. */
  since: string;
  /** Last day, `YYYY-MM-DD`, inclusive; absent means no upper bound. */
  until?: string;
}

const STEP_NAMES = [
  "Implementer",
  "Review inside the run",
  "Separate PR review",
  "Checks",
  "Explore",
  "Update branch",
  "Other",
] as const;
type StepName = (typeof STEP_NAMES)[number];

interface StepTotals {
  name: StepName;
  /** Summed seconds, or `not-recorded` when no phase of the step had any. */
  seconds: number | "not-recorded";
  /** Weighted tokens, `not-recorded` when no phase reported any, `not-applicable` for checks. */
  tokens: number | "not-recorded" | "not-applicable";
  /** Phases that reported no seconds or no tokens. */
  missingSeconds: number;
  missingTokens: number;
}

interface StepAccumulator {
  seconds: number | undefined;
  tokens: number | undefined;
  missingSeconds: number;
  missingTokens: number;
}

interface FixTally {
  total: number;
  /** Reviews whose record has neither a list of fixes nor a count, so their fixes are unknown, not zero. */
  reviewsWithoutFixCount: number;
  bySeverity: { required: number; optional: number; "not recorded": number };
  byType: Record<string, number>;
}

interface RepeatedMistake {
  mistakeType: string;
  count: number;
  pullRequests: PullRequestRef[];
}

export interface Report {
  range: ReportRange;
  weights: Weights;
  records: number;
  /** Comments carrying a record marker whose record could not be read (a schema 1 record, or a damaged one). */
  noRecord: number;
  byOperation: Record<string, number>;
  /** Per operation, so the Implement rate can be read apart from Explore and review runs. */
  byStopCategory: Record<string, Record<string, number>>;
  /** Per operation: the wait from the request label to the run's start, and the run's own time. */
  times: Record<string, { queued: Median; run: Median }>;
  /** By day, then operation. */
  cache: CacheDay[];
  sizes: SizeRow[];
  steps: StepTotals[];
  fixes: {
    "Review inside the run": FixTally;
    "Separate PR review": FixTally;
  };
  repeated: RepeatedMistake[];
}

export const weighted = (
  tokens: Exclude<RunRecordTokens, "not-reported">,
  w: Weights,
) =>
  tokens.input +
  tokens.cacheRead * w.cacheRead +
  tokens.cacheWrite * w.cacheWrite +
  tokens.output * w.output;

function stepOf(record: RunRecord, phase: string): StepName {
  // The checks run no model, in whichever operation they ran.
  if (phase === "checks") return "Checks";
  if (record.operation === "review") return "Separate PR review";
  if (record.operation === "explore") return "Explore";
  if (record.operation === "update-branch") return "Update branch";
  if (record.operation !== "implement") return "Other";
  if (phase === "implementation" || phase === "correction")
    return "Implementer";
  if (phase === "review") return "Review inside the run";
  return "Other";
}

const emptyTally = (): FixTally => ({
  total: 0,
  reviewsWithoutFixCount: 0,
  bySeverity: { required: 0, optional: 0, [NOT_RECORDED]: 0 },
  byType: {},
});

const pullRequestOf = (
  record: RunRecord,
  repository: string,
): PullRequestRef | null => {
  const number =
    record.pullRequest ??
    (record.operation === "review" ? record.target.number : null);
  return number === null
    ? null
    : { repository: record.target.repository ?? repository, number };
};

const dayOf = (createdAt: string) => createdAt.slice(0, 10);

const inRange = (createdAt: string, range: ReportRange) => {
  const day = dayOf(createdAt);
  return (
    day >= range.since && (range.until === undefined || day <= range.until)
  );
};

/** The report over the comments in `range`; pure, so the data source stays at the edge. */
export function buildReport(
  comments: ReportComment[],
  range: ReportRange,
  weights: Weights = DEFAULT_WEIGHTS,
  readSizes: ReadSizes = () => new Map(),
): Report {
  // A step is in the map once a phase of it was seen; a total stays undefined until some phase reported it.
  const totals = new Map<StepName, StepAccumulator>();
  const totalsOf = (step: StepName) => {
    const found = totals.get(step);
    if (found) return found;
    const created: StepAccumulator = {
      seconds: undefined,
      tokens: undefined,
      missingSeconds: 0,
      missingTokens: 0,
    };
    totals.set(step, created);
    return created;
  };
  const fixes = {
    "Review inside the run": emptyTally(),
    "Separate PR review": emptyTally(),
  };
  const repeated = new Map<
    string,
    { count: number; prs: Map<string, PullRequestRef> }
  >();
  const byOperation: Record<string, number> = {};
  const byStopCategory: Record<string, Record<string, number>> = {};
  const timesByOperation = new Map<
    string,
    Pick<RunRecord, "queuedSeconds" | "runSeconds">[]
  >();
  const seenRuns = new Set<string>();
  const runs: DatedRun[] = [];
  let records = 0;
  let noRecord = 0;

  const addFix = (
    tally: FixTally,
    severity: string | null,
    mistakeType: string | null,
    pullRequest: PullRequestRef | null,
  ) => {
    tally.total += 1;
    if (severity === "required" || severity === "optional")
      tally.bySeverity[severity] += 1;
    else tally.bySeverity[NOT_RECORDED] += 1;
    const type = mistakeType ?? NOT_RECORDED;
    tally.byType[type] = (tally.byType[type] ?? 0) + 1;
    if (mistakeType === null) return;
    const entry = repeated.get(mistakeType) ?? { count: 0, prs: new Map() };
    entry.count += 1;
    if (pullRequest !== null)
      entry.prs.set(pullRequestUrl(pullRequest), pullRequest);
    repeated.set(mistakeType, entry);
  };

  for (const comment of comments) {
    if (!inRange(comment.createdAt, range)) continue;
    if (!comment.body.includes(`<!-- ${RUN_RECORD_MARKER_PREFIX}`)) continue;
    const { record } = parseRunComment(comment.body);
    if (!record) {
      noRecord += 1;
      continue;
    }
    // The same run read twice (a repository named twice, a re-posted comment) is one run.
    const runKey = record.runId ?? record.taskId;
    if (runKey !== null) {
      const key = `${comment.repository}:${runKey}`;
      if (seenRuns.has(key)) continue;
      seenRuns.add(key);
    }
    records += 1;
    runs.push({
      day: dayOf(comment.createdAt),
      record,
      pullRequest: pullRequestOf(record, comment.repository),
    });
    const operation = record.operation ?? "unknown";
    byOperation[operation] = (byOperation[operation] ?? 0) + 1;
    timesByOperation.set(operation, [
      ...(timesByOperation.get(operation) ?? []),
      record,
    ]);
    const stops = (byStopCategory[operation] ??= {});
    stops[record.stopCategory] = (stops[record.stopCategory] ?? 0) + 1;

    for (const phase of record.phases) {
      const step = stepOf(record, phase.name);
      const total = totalsOf(step);
      if (phase.seconds === null) total.missingSeconds += 1;
      else total.seconds = (total.seconds ?? 0) + phase.seconds;
      if (step === "Checks") continue;
      const cost = record.cost.phases.find(
        (entry) => entry.name === phase.name && entry.attempt === phase.attempt,
      );
      if (!cost || cost.tokens === "not-reported") total.missingTokens += 1;
      else total.tokens = (total.tokens ?? 0) + weighted(cost.tokens, weights);
    }

    const gate = record.review;
    if (typeof gate !== "object") continue;
    const tally =
      record.operation === "review"
        ? fixes["Separate PR review"]
        : record.operation === "implement"
          ? fixes["Review inside the run"]
          : null;
    if (!tally) continue;
    const pullRequest = pullRequestOf(record, comment.repository);
    if (gate.fixes)
      for (const fix of gate.fixes)
        addFix(tally, fix.severity, fix.mistakeType, pullRequest);
    else if (typeof gate.fixed !== "number") tally.reviewsWithoutFixCount += 1;
    else
      for (let index = 0; index < gate.fixed; index += 1)
        addFix(tally, null, null, pullRequest);
  }

  const steps = STEP_NAMES.flatMap((name): StepTotals[] => {
    const total = totals.get(name);
    if (!total) return [];
    return [
      {
        name,
        seconds: total.seconds ?? "not-recorded",
        tokens:
          name === "Checks"
            ? "not-applicable"
            : (total.tokens ?? "not-recorded"),
        missingSeconds: total.missingSeconds,
        missingTokens: total.missingTokens,
      },
    ];
  });
  return {
    range,
    weights,
    records,
    noRecord,
    byOperation,
    byStopCategory,
    times: Object.fromEntries(
      [...timesByOperation].map(([operation, ofOperation]) => [
        operation,
        {
          queued: medianOf(ofOperation.map((run) => run.queuedSeconds)),
          run: medianOf(ofOperation.map((run) => run.runSeconds)),
        },
      ]),
    ),
    cache: cacheByDay(runs),
    sizes: sizeRows(runs, (usage) => weighted(usage, weights), readSizes),
    steps,
    fixes,
    repeated: [...repeated]
      .map(([mistakeType, entry]) => ({
        mistakeType,
        count: entry.count,
        pullRequests: [...entry.prs]
          .map(([, pullRequest]) => pullRequest)
          .sort(
            (a, b) =>
              a.repository.localeCompare(b.repository) || a.number - b.number,
          ),
      }))
      // A mistake repeats across pull requests, not within one, so those come first.
      .sort(
        (a, b) =>
          b.pullRequests.length - a.pullRequests.length ||
          b.count - a.count ||
          a.mistakeType.localeCompare(b.mistakeType),
      ),
  };
}

const share = (value: number | string, total: number) =>
  typeof value === "number" && total > 0
    ? `${Math.round((value / total) * 100)}%`
    : "";

const cell = (value: number | string, total: number) => {
  if (value === "not-recorded") return NOT_RECORDED;
  if (value === "not-applicable") return "not applicable";
  const rounded = typeof value === "number" ? Math.round(value) : value;
  return `${rounded} (${share(value, total)})`;
};

const medianCells = ({ median, missing }: Median) =>
  `${median === "not-recorded" ? NOT_RECORDED : Math.round(median)} | ${missing}`;

const countsLine = (counts: Record<string, number>) =>
  Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name} ${value}`)
    .join(", ") || "none";

/** The assumed baseline: 8 of 20 Implement runs, counted on 2026-12-04 (issue #1284). */
const IMPLEMENT_BASELINE = "baseline 8 of 20 on 2026-12-04";

/** The Implement success rate, with `completed` (a success handoff, GLOSSARY.md "Stop category") as success. */
function implementRateLine(stops: Record<string, number> | undefined) {
  const total = Object.values(stops ?? {}).reduce((sum, n) => sum + n, 0);
  if (total === 0) return `Implement: no runs; ${IMPLEMENT_BASELINE}.`;
  const completed = stops?.completed ?? 0;
  return `Implement: ${completed} of ${total} runs ended completed (${Math.round((completed / total) * 100)}%); ${IMPLEMENT_BASELINE}.`;
}

/** The report as text for a terminal or an issue comment. */
export function renderReport(report: Report): string {
  const totalSeconds = report.steps.reduce(
    (sum, step) => sum + (typeof step.seconds === "number" ? step.seconds : 0),
    0,
  );
  const totalTokens = report.steps.reduce(
    (sum, step) => sum + (typeof step.tokens === "number" ? step.tokens : 0),
    0,
  );
  const lines = [
    `Run report ${report.range.since} to ${report.range.until ?? "now"}`,
    "",
    `Runs with a record: ${report.records}. Runs with no record (unreadable or older schema): ${report.noRecord}.`,
    `By operation: ${countsLine(report.byOperation)}.`,
    ...Object.entries(report.byStopCategory)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([operation, stops]) =>
          `Stop category, ${operation}: ${countsLine(stops)}.`,
      ),
    implementRateLine(report.byStopCategory.implement),
    "",
    "| Operation | Median queue wait (s) | Runs with none recorded | Median run time (s) | Runs with none recorded |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(report.times)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([operation, { queued, run }]) =>
          `| ${operation} | ${medianCells(queued)} | ${medianCells(run)} |`,
      ),
    "",
    `Weighted tokens count cache reads at ${report.weights.cacheRead}, cache writes at ${report.weights.cacheWrite} and output at ${report.weights.output}, relative to input (an assumed price ratio).`,
    "",
    "| Step | Seconds | Weighted tokens | Phases missing seconds / tokens |",
    "| --- | --- | --- | --- |",
    ...report.steps.map(
      (step) =>
        `| ${step.name} | ${cell(step.seconds, totalSeconds)} | ${cell(step.tokens, totalTokens)} | ${step.missingSeconds} / ${step.missingTokens} |`,
    ),
    ...measureLines(report.cache, report.sizes),
    "",
    "Fixes per review (severity is the reviewer's own word):",
  ];
  for (const [name, tally] of Object.entries(report.fixes)) {
    const severity = Object.entries(tally.bySeverity)
      .map(([key, value]) => `${key} ${value}`)
      .join(", ");
    const unknown =
      tally.reviewsWithoutFixCount > 0
        ? ` Reviews with no fix count recorded: ${tally.reviewsWithoutFixCount}.`
        : "";
    lines.push(
      `- ${name}: ${tally.total} fixes. Severity: ${severity}. Type: ${countsLine(tally.byType)}.${unknown}`,
    );
  }
  lines.push(
    "",
    "Mistakes repeated most (fixes of the review inside the run and the separate PR review together):",
  );
  if (report.repeated.length === 0) lines.push("- none recorded");
  for (const entry of report.repeated)
    lines.push(
      entry.pullRequests.length === 0
        ? `- ${entry.mistakeType}: ${entry.count} fixes, no pull request recorded`
        : `- ${entry.mistakeType}: ${entry.count} fixes in ${entry.pullRequests.length} pull requests ${entry.pullRequests.map(pullRequestUrl).join(" ")}`,
    );
  lines.push(
    "",
    "The records do not say who caused a problem: a second review may be fixing the first review's commit.",
  );
  return lines.join("\n");
}

const runGh: RunGh = (args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 1 << 30,
    // A failed call's standard error is in the thrown error, so it is not also written through.
    stdio: "pipe",
  });

// The comments of `repository` since `since` that carry a run record marker, read through the given `gh` runner.
// The response is GitHub's REST "List issue comments for a repository" (`GET /repos/{owner}/{repo}/issues/comments`):
// `body` and `created_at` are its documented fields, and `since` filters on the comment's update time, so `inRange`
// filters again on its creation day.
export function fetchComments(
  repository: string,
  since: string,
  gh: RunGh,
): ReportComment[] {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repository}/issues/comments?since=${since}T00:00:00Z&per_page=100`,
    "--jq",
    `.[] | select(.body | contains("${RUN_RECORD_MARKER_PREFIX}")) | {body, createdAt: .created_at}`,
  ]);
  const comments: ReportComment[] = [];
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "body" in parsed &&
      "createdAt" in parsed &&
      typeof parsed.body === "string" &&
      typeof parsed.createdAt === "string"
    )
      comments.push({
        repository,
        body: parsed.body,
        createdAt: parsed.createdAt,
      });
  }
  return comments;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

// A day in the form `YYYY-MM-DD` that exists on the calendar.
const isDay = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    DAY.test(value) &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
};

/** The repositories and range a command line names; throws a message to print when it is not valid. */
export function parseArguments(argv: string[]) {
  const repositories: string[] = [];
  let since: string | undefined;
  let until: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1] ?? "";
    if (flag === "--repo") repositories.push(value);
    else if (flag === "--since") since = value;
    else if (flag === "--until") until = value;
    else throw new Error(`Unknown argument ${String(flag)}.`);
  }
  for (const repository of repositories)
    if (!isRepositoryName(repository))
      throw new Error(
        `The repository must be owner/repo, not "${repository}".`,
      );
  if (repositories.length === 0) throw new Error("Give at least one --repo.");
  if (since === undefined || !isDay(since))
    throw new Error("Give --since as YYYY-MM-DD.");
  if (until !== undefined && !isDay(until))
    throw new Error("Give --until as YYYY-MM-DD.");
  if (until !== undefined && until < since)
    throw new Error("--until must not be before --since.");
  return { repositories, range: { since, until } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { repositories, range } = parseArguments(process.argv.slice(2));
    const comments = repositories.flatMap((repository) =>
      fetchComments(repository, range.since, runGh),
    );
    const report = buildReport(comments, range, DEFAULT_WEIGHTS, (refs) =>
      fetchPullRequestSizes(refs, runGh, (message) => console.error(message)),
    );
    console.log(renderReport(report));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
