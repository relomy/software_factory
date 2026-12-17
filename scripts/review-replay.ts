// The pure parts of the review replay harness (docs/coordinator/review-replay.md): the manifest, the saved report,
// keyword scoring of known defects and the comparison of two reports. The model run is in review-replay-cli.ts.
import { RESULT_ENVELOPE_KEY } from "../coordinator/result-schema.ts";
import type {
  ReviewCriterion,
  ReviewFinding,
} from "../coordinator/review-findings.ts";
import { checkBeforeMergingLines } from "../coordinator/review-gate.ts";

export interface KnownDefect {
  id: string;
  text: string;
  keywords: string[];
  /** What keeps a review from confirming this by running tests; not scored. */
  limitedBy?: string;
}

export interface ManifestEntry {
  repository: string;
  number: number;
  defects: KnownDefect[];
}

export interface Manifest {
  schemaVersion: 1;
  pullRequests: ManifestEntry[];
}

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function defectOf(value: unknown, at: string): KnownDefect {
  if (!isRecord(value)) throw new Error(`${at}: a defect must be an object`);
  const { id, text, keywords, limitedBy } = value;
  if (!isText(id)) throw new Error(`${at}: a defect needs an id`);
  const where = `${at} defect ${id}`;
  if (!isText(text)) throw new Error(`${where}: text must be a string`);
  if (!Array.isArray(keywords) || !keywords.length || !keywords.every(isText))
    throw new Error(`${where}: keywords must be a non-empty list of strings`);
  if (limitedBy !== undefined && !isText(limitedBy))
    throw new Error(`${where}: limitedBy must be a non-empty string`);
  return limitedBy === undefined
    ? { id, text, keywords }
    : { id, text, keywords, limitedBy };
}

/** The checked-in manifest. Its fields are ours: no other program writes it. */
export function parseManifest(text: string): Manifest {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || raw.schemaVersion !== 1)
    throw new Error("manifest: schemaVersion must be 1");
  if (!Array.isArray(raw.pullRequests))
    throw new Error("manifest: pullRequests must be a list");
  const pullRequests = raw.pullRequests.map((item: unknown) => {
    if (!isRecord(item))
      throw new Error("manifest: an entry must be an object");
    const { repository, number, defects } = item;
    if (!isText(repository) || !/^[\w.-]+\/[\w.-]+$/.test(repository))
      throw new Error(
        `manifest: repository must be owner/name, got ${String(repository)}`,
      );
    if (!Number.isSafeInteger(number) || (number as number) < 1)
      throw new Error(
        `manifest: ${repository} number must be a positive integer`,
      );
    if (!Array.isArray(defects))
      throw new Error(
        `manifest: ${repository}#${String(number)} defects must be a list`,
      );
    const at = `manifest: ${repository}#${String(number)}`;
    return {
      repository,
      number: number as number,
      defects: defects.map((defect: unknown) => defectOf(defect, at)),
    };
  });
  const seen = new Set<string>();
  for (const { repository, number, defects } of pullRequests) {
    const name = `${repository}#${number}`;
    if (seen.has(name)) throw new Error(`manifest: ${name} is listed twice`);
    seen.add(name);
    const ids = new Set<string>();
    for (const { id } of defects) {
      if (ids.has(id))
        throw new Error(`manifest: ${name} lists defect ${id} twice`);
      ids.add(id);
    }
  }
  return { schemaVersion: 1, pullRequests };
}

export interface ScoredItem {
  source: "finding" | "to-check";
  text: string;
}

export interface DefectScore {
  id: string;
  result: "matched" | "not-matched";
  matchedText: string | null;
  limitedBy?: string;
}

/** A defect is matched when any keyword occurs, ignoring case, in text the review produced (a finding or a reason the
 * reviewer wrote). No model decides. */
export function scoreDefects(
  defects: readonly KnownDefect[],
  items: readonly ScoredItem[],
): DefectScore[] {
  return defects.map(({ id, keywords, limitedBy }) => {
    const lowered = keywords.map((keyword) => keyword.toLowerCase());
    const hit = items.find(({ text }) =>
      lowered.some((keyword) => text.toLowerCase().includes(keyword)),
    );
    const score: DefectScore = hit
      ? { id, result: "matched", matchedText: hit.text }
      : { id, result: "not-matched", matchedText: null };
    return limitedBy === undefined ? score : { ...score, limitedBy };
  });
}

export interface ReplayOptions {
  provider: string | null;
  model: string | null;
  promptRevision: string;
}

export interface ReplayEntry {
  repository: string;
  number: number;
  /** `replayed` has a review result; `no-result` ran but submitted no accepted review; `skipped` and `failed` ran no
   * review (`skipReason` says why). */
  status: "replayed" | "no-result" | "skipped" | "failed";
  skipReason?: string;
  findings?: { submitted: number | null; fixed: number | null };
  review?: {
    findings: ReviewFinding[];
    criteria: ReviewCriterion[];
    gate: unknown;
    /** The audit the review submitted (`coordinator/review-audit.ts`); absent when it returned none. */
    audit?: unknown;
    /** The same-session correction turns the review needed (not a resumed continuation); null where the run record did not keep them. */
    repairs: number | null;
  };
  toCheck: string[];
  /** Model commands the run made and the wall seconds it took; null where a baseline never recorded them. */
  commands: number | null;
  seconds: number | null;
  defects: DefectScore[];
}

export interface ReplayReport {
  schemaVersion: 1;
  kind: "review-replay-report";
  createdAt: string;
  options: ReplayOptions;
  /** Where the figures come from, when a person rather than a replay wrote the report. */
  note?: string;
  entries: ReplayEntry[];
}

const STATUSES = ["replayed", "no-result", "skipped", "failed"];

function checkEntry(value: unknown, index: number): void {
  const at = `report: entry ${index}`;
  if (!isRecord(value)) throw new Error(`${at} must be an object`);
  const { repository, number, status, toCheck, defects } = value;
  if (!isText(repository))
    throw new Error(`${at}: repository must be a string`);
  const name = `${at} (${repository})`;
  if (!Number.isSafeInteger(number))
    throw new Error(`${name}: number must be an integer`);
  if (typeof status !== "string" || !STATUSES.includes(status))
    throw new Error(`${name}: status must be one of ${STATUSES.join(", ")}`);
  if (!Array.isArray(toCheck) || !toCheck.every(isText))
    throw new Error(`${name}: toCheck must be a list of strings`);
  if (
    !Array.isArray(defects) ||
    !defects.every(
      (defect: unknown) =>
        isRecord(defect) &&
        isText(defect.id) &&
        (defect.result === "matched" || defect.result === "not-matched"),
    )
  )
    throw new Error(`${name}: defects must be a list of scored defects`);
}

export function parseReport(text: string): ReplayReport {
  const saved = JSON.parse(text) as ReplayReport;
  if (
    saved?.kind !== "review-replay-report" ||
    saved.schemaVersion !== 1 ||
    !Array.isArray(saved.entries)
  )
    throw new Error("not a review-replay-report (schemaVersion 1)");
  saved.entries.forEach(checkEntry);
  return saved;
}

const asRecord = (value: unknown): Raw => (isRecord(value) ? value : {});

// The review result the model submitted: the last accepted submission of a review phase in the run summary
// (coordinator/README.md "Ended-run output"; coordinator/run-summary.ts), unwrapped from the result envelope member
// the writer gives an enforced turn's final object (`RESULT_ENVELOPE_KEY`, coordinator/result-schema.ts); a submission
// without the envelope is read as the result itself.
function submittedReview(summary: Raw): Raw | undefined {
  const phases = Array.isArray(summary.phases) ? summary.phases : [];
  const submissions = phases
    .map(asRecord)
    .filter(({ kind }) => kind === "review")
    .flatMap(({ submissions: found }) => {
      const { available, attempts } = asRecord(found);
      return available === true && Array.isArray(attempts)
        ? (attempts as unknown[])
        : [];
    })
    .map(asRecord)
    .filter(({ status }) => status === "accepted" || status === null);
  const last = submissions.at(-1)?.submitted;
  const body = asRecord(asRecord(last)[RESULT_ENVELOPE_KEY] ?? last);
  return body.result === "reviewed" ? body : undefined;
}

function commandsOf(summary: Raw): number {
  const phases = Array.isArray(summary.phases) ? summary.phases : [];
  return phases
    .map(asRecord)
    .flatMap(({ modelCommands }) =>
      Array.isArray(modelCommands) ? (modelCommands as unknown[]) : [],
    )
    .reduce<number>((sum, record) => {
      const { commands } = asRecord(record);
      return sum + (Array.isArray(commands) ? commands.length : 0);
    }, 0);
}

const countOrNull = (value: unknown) =>
  typeof value === "number" ? value : null;

export interface RunFacts {
  repository: string;
  number: number;
  defects: readonly KnownDefect[];
  /** The parsed `run-summary-<runId>.json`. */
  summary: unknown;
  /** The `review` member of the run record the CLI printed. */
  runRecordReview: unknown;
  seconds: number;
}

export function entryFromRun(facts: RunFacts): ReplayEntry {
  const { repository, number, defects, runRecordReview, seconds } = facts;
  const summary = asRecord(facts.summary);
  const commands = commandsOf(summary);
  const review = submittedReview(summary);
  if (!review)
    return {
      repository,
      number,
      status: "no-result",
      toCheck: [],
      commands,
      seconds,
      defects: scoreDefects(defects, []),
    };
  const findings = (review.findings ?? []) as ReviewFinding[];
  const criteria = (review.criteria ?? []) as ReviewCriterion[];
  const toCheck = checkBeforeMergingLines({ findings, criteria }).filter(
    (line) => line.startsWith("- "),
  );
  const gate = asRecord(runRecordReview);
  // Only text the review produced is scored: a criterion's name and text come from the issue, so a criterion that
  // echoes a defect's wording must not count as the review finding it.
  const items: ScoredItem[] = [
    ...findings.map(({ title, path, body, reason }) => ({
      source: "finding" as const,
      text: `${title} (${path}): ${body}${reason ? ` ${reason}` : ""}`,
    })),
    ...criteria.flatMap(({ reason }) =>
      isText(reason) ? [{ source: "to-check" as const, text: reason }] : [],
    ),
  ];
  return {
    repository,
    number,
    status: "replayed",
    findings: {
      submitted: countOrNull(gate.findings) ?? findings.length,
      fixed:
        countOrNull(gate.fixed) ??
        findings.filter(({ disposition }) => disposition === "fixed").length,
    },
    review: {
      findings,
      criteria,
      gate: runRecordReview,
      ...(isRecord(review.audit) ? { audit: review.audit } : {}),
      repairs: countOrNull(gate.repairs),
    },
    toCheck,
    commands,
    seconds,
    defects: scoreDefects(defects, items),
  };
}

/** An entry that ran no accepted review: `failed` (the review refused or crashed) or `skipped`. */
export function unreplayedEntry(
  facts: Pick<RunFacts, "repository" | "number" | "defects"> & {
    status: "failed" | "skipped";
    reason: string;
    /** Wall seconds the failed run took; null for a skipped one. */
    seconds: number | null;
  },
): ReplayEntry {
  const { repository, number, defects, seconds, status, reason } = facts;
  return {
    repository,
    number,
    status,
    skipReason: reason,
    toCheck: [],
    commands: null,
    seconds,
    defects: status === "failed" ? scoreDefects(defects, []) : [],
  };
}

/** `entryFromRun` for the run summary's text: a missing (`null`) or unparsable summary is that entry `failed`, with
 * the reason, so the rest of the replay and its report go on. */
export function entryFromSummaryText(
  facts: Omit<RunFacts, "summary"> & { summaryText: string | null },
): ReplayEntry {
  const { summaryText, ...rest } = facts;
  const failed = (reason: string) =>
    unreplayedEntry({ ...rest, status: "failed", reason });
  if (summaryText === null) return failed("the run wrote no run summary");
  let summary: unknown;
  try {
    summary = JSON.parse(summaryText);
  } catch {
    return failed("the run summary is not valid JSON");
  }
  if (!isRecord(summary)) return failed("the run summary is not an object");
  return entryFromRun({ ...rest, summary });
}

/** The coordinator command line that replays a review of a pull request (`review --pr --replay`: it reads GitHub and
 * writes nothing there; docs/coordinator/run-lifecycle.md). */
export function reviewCommandArguments(facts: {
  number: number;
  checkout: string;
  runner: string;
  stateDirectory: string;
  provider: string;
  model: string;
  /** Forwarded verbatim; `review` alone decides which provider each pairs with. */
  claudeTokenFile?: string | null;
  codexHome?: string | null;
}): string[] {
  const { number, checkout, runner, stateDirectory, provider, model } = facts;
  return [
    "coordinator/cli.ts",
    "review",
    "--pr",
    String(number),
    "--repo",
    checkout,
    "--replay",
    "--runner",
    runner,
    "--state-dir",
    stateDirectory,
    "--provider",
    provider,
    "--model",
    model,
    ...(facts.claudeTokenFile
      ? ["--claude-token-file", facts.claudeTokenFile]
      : []),
    ...(facts.codexHome ? ["--codex-home", facts.codexHome] : []),
  ];
}

/** The `review` arguments of one replayed pull request: the replay's own options plus the per-run checkout and state
 * directory. */
export function replayReviewArguments(facts: {
  number: number;
  checkout: string;
  stateDirectory: string;
  options: ReplayArguments;
}): string[] {
  const { number, checkout, stateDirectory, options } = facts;
  return reviewCommandArguments({
    number,
    checkout,
    runner: options.runner,
    stateDirectory,
    provider: options.provider,
    model: options.model,
    claudeTokenFile: options.claudeTokenFile,
    codexHome: options.codexHome,
  });
}

/** The ended-run summary a coordinator command prints to stdout: `JSON.stringify(summary, null, 2)` in
 * coordinator/run-execution.ts, so it opens on a line that is only `{` and closes on one that is only `}`. Log lines
 * before it and the unpublished report after it may hold braces, so the first such span that parses as an object
 * with a `taskId` and a `runId` is the summary (the report after it ends in a fenced run record that has both too;
 * coordinator/README.md "Ended-run output"). */
export function endedRunSummary(
  stdout: string,
): Record<string, unknown> | undefined {
  const lines = stdout.split("\n");
  for (let start = 0; start < lines.length; start += 1) {
    if (lines[start] !== "{") continue;
    for (let end = start + 1; end < lines.length; end += 1) {
      if (lines[end] !== "}") continue;
      try {
        const parsed: unknown = JSON.parse(
          lines.slice(start, end + 1).join("\n"),
        );
        if (isRecord(parsed) && isText(parsed.taskId) && isText(parsed.runId))
          return parsed;
      } catch {
        // not the whole object yet: try a later closing line
      }
    }
  }
  return undefined;
}

export const USAGE = `usage:
  node scripts/review-replay-cli.ts replay --out <report.json> --provider <p> --model <m>
      [--checkout <owner/name>=<path>]... [--prompt-revision <git ref>] [--manifest <file>] [--runner <r>]
      [--claude-token-file <file>] [--codex-home <dir>] [--keep-state <dir>]
  node scripts/review-replay-cli.ts compare <baseline.json> <candidate.json>`;

export interface ReplayArguments {
  out: string;
  checkouts: Map<string, string>;
  provider: string;
  model: string;
  promptRevision: string | null;
  /** A manifest file, or null for the checked-in one. */
  manifest: string | null;
  runner: string;
  /** Credentials for each `review`, forwarded verbatim and never recorded in the report. */
  claudeTokenFile: string | null;
  codexHome: string | null;
  /** A directory to keep each replay's state directory under, or null for a temporary one that is removed. Never
   * recorded in the report. */
  keepState: string | null;
}

const VALUE_FLAGS = new Set([
  "--out",
  "--provider",
  "--model",
  "--prompt-revision",
  "--manifest",
  "--runner",
  "--checkout",
  "--claude-token-file",
  "--codex-home",
  "--keep-state",
]);

export function parseReplayArguments(args: string[]): ReplayArguments {
  const values = new Map<string, string>();
  const checkouts = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = String(args[index]);
    if (!VALUE_FLAGS.has(flag))
      throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error(`${flag} requires a value\n${USAGE}`);
    index += 1;
    if (flag === "--checkout") {
      const split = value.indexOf("=");
      const [repository, path] = [
        value.slice(0, split),
        value.slice(split + 1),
      ];
      if (split < 1 || !path)
        throw new Error(`--checkout wants <owner/name>=<path>\n${USAGE}`);
      checkouts.set(repository, path);
    } else values.set(flag, value);
  }
  const need = (flag: string) => {
    const value = values.get(flag);
    if (!value) throw new Error(`${flag} is required\n${USAGE}`);
    return value;
  };
  const parsed: ReplayArguments = {
    out: need("--out"),
    provider: need("--provider"),
    model: need("--model"),
    checkouts,
    promptRevision: values.get("--prompt-revision") ?? null,
    manifest: values.get("--manifest") ?? null,
    runner: values.get("--runner") ?? "sandcastle",
    claudeTokenFile: values.get("--claude-token-file") ?? null,
    codexHome: values.get("--codex-home") ?? null,
    keepState: values.get("--keep-state") ?? null,
  };
  return parsed;
}

/** The saved report. Its options are provider, model and prompt revision only: credential flags never reach it. */
export function replayReport(facts: {
  options: ReplayArguments;
  promptRevision: string;
  createdAt: string;
  entries: ReplayEntry[];
}): ReplayReport {
  const { options, promptRevision, createdAt, entries } = facts;
  return {
    schemaVersion: 1,
    kind: "review-replay-report",
    createdAt,
    options: {
      provider: options.provider,
      model: options.model,
      promptRevision,
    },
    entries,
  };
}

export interface ComparisonRow {
  repository: string;
  number: number;
  /** Set when the pull request has no replayed entry on both sides. */
  unpaired?: string;
  newlyFound: string[];
  lost: string[];
  limited: Array<{ id: string; limitedBy: string }>;
  commandsChange: number | null;
  secondsChange: number | null;
  findingsChange: number | null;
}

const difference = (
  from: number | null | undefined,
  to: number | null | undefined,
) =>
  typeof from === "number" && typeof to === "number"
    ? Math.round((to - from) * 100) / 100
    : null;

const keyOf = ({ repository, number }: ReplayEntry) =>
  `${repository}#${number}`;
const hasResult = ({ status }: ReplayEntry) =>
  status === "replayed" || status === "no-result";

const stateOf = (entry: ReplayEntry | undefined) =>
  entry
    ? `${entry.status}${entry.skipReason ? `: ${entry.skipReason}` : ""}`
    : "absent";

// Why a pull request is not compared: replayed on one side only, or not replayed on a side.
function unpairedNote(
  from: ReplayEntry | undefined,
  to: ReplayEntry | undefined,
) {
  if (from && hasResult(from) && !to) return "only in baseline";
  if (to && hasResult(to) && !from) return "only in candidate";
  return `not compared (baseline ${stateOf(from)}, candidate ${stateOf(to)})`;
}

const matchedIds = (entry: ReplayEntry) =>
  new Set(
    entry.defects
      .filter(({ result }) => result === "matched")
      .map(({ id }) => id),
  );

/** Per pull request in either report: defects newly found, defects lost and the changes in commands, seconds and
 * findings (candidate minus baseline). A pull request not replayed on both sides is listed with the reason. */
export function compareReports(
  baseline: ReplayReport,
  candidate: ReplayReport,
): ComparisonRow[] {
  const before = new Map(
    baseline.entries.map((entry) => [keyOf(entry), entry]),
  );
  const after = new Map(
    candidate.entries.map((entry) => [keyOf(entry), entry]),
  );
  return [...new Set([...before.keys(), ...after.keys()])].map((key) => {
    const from = before.get(key);
    const to = after.get(key);
    const entry = (from ?? to) as ReplayEntry;
    const { repository, number } = entry;
    if (!from || !to || !hasResult(from) || !hasResult(to))
      return {
        repository,
        number,
        unpaired: unpairedNote(from, to),
        newlyFound: [],
        lost: [],
        limited: [],
        commandsChange: null,
        secondsChange: null,
        findingsChange: null,
      };
    const had = matchedIds(from);
    const has = matchedIds(to);
    return {
      repository,
      number,
      newlyFound: [...has].filter((id) => !had.has(id)),
      lost: [...had].filter((id) => !has.has(id)),
      limited: to.defects.flatMap(({ id, result, limitedBy }) =>
        result === "not-matched" && limitedBy ? [{ id, limitedBy }] : [],
      ),
      commandsChange: difference(from.commands, to.commands),
      secondsChange: difference(from.seconds, to.seconds),
      findingsChange: difference(
        from.findings?.submitted,
        to.findings?.submitted,
      ),
    };
  });
}

const signed = (value: number | null) =>
  value === null ? "n/a" : value > 0 ? `+${value}` : `${value}`;
const list = (ids: string[]) => (ids.length ? ids.join(", ") : "none");

/** `notes` (each report's `note`) print first, so a hand-written report is not read as a replay. */
export function formatComparison(
  rows: readonly ComparisonRow[],
  notes: ReadonlyArray<readonly [string, string | undefined]> = [],
): string {
  const header = notes.flatMap(([side, note]) =>
    note ? [`${side} note: ${note}`] : [],
  );
  const body = rows
    .map((row) => {
      const name = `${row.repository}#${row.number}`;
      if (row.unpaired) return `${name}: ${row.unpaired}`;
      return [
        name,
        `  defects newly found: ${list(row.newlyFound)}`,
        `  defects lost: ${list(row.lost)}`,
        ...row.limited.map(
          ({ id, limitedBy }) => `  not matched, limited: ${id} (${limitedBy})`,
        ),
        `  commands ${signed(row.commandsChange)}, seconds ${signed(row.secondsChange)}, findings ${signed(row.findingsChange)}`,
      ].join("\n");
    })
    .join("\n");
  return [...header, body].join("\n");
}
