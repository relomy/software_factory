// The pure parts of the review replay harness (docs/coordinator/review-replay.md): the manifest, the saved report,
// keyword scoring of known defects and the comparison of two reports. The model run is in review-replay-cli.ts.
import {
  checkBeforeMergingLines,
  type ReviewCriterion,
  type ReviewFinding,
} from "../coordinator/review-findings.ts";

export interface KnownDefect {
  id: string;
  text: string;
  keywords: string[];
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
  const { id, text, keywords } = value;
  if (!isText(id)) throw new Error(`${at}: a defect needs an id`);
  const where = `${at} defect ${id}`;
  if (!isText(text)) throw new Error(`${where}: text must be a string`);
  if (!Array.isArray(keywords) || !keywords.length || !keywords.every(isText))
    throw new Error(`${where}: keywords must be a non-empty list of strings`);
  return { id, text, keywords };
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
}

/** A defect is matched when any keyword occurs, ignoring case, in a finding or a to-check item. No model decides. */
export function scoreDefects(
  defects: readonly KnownDefect[],
  items: readonly ScoredItem[],
): DefectScore[] {
  return defects.map(({ id, keywords }) => {
    const lowered = keywords.map((keyword) => keyword.toLowerCase());
    const hit = items.find(({ text }) =>
      lowered.some((keyword) => text.toLowerCase().includes(keyword)),
    );
    return hit
      ? { id, result: "matched", matchedText: hit.text }
      : { id, result: "not-matched", matchedText: null };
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

export function parseReport(text: string): ReplayReport {
  const saved = JSON.parse(text) as ReplayReport;
  if (
    saved?.kind !== "review-replay-report" ||
    saved.schemaVersion !== 1 ||
    !Array.isArray(saved.entries)
  )
    throw new Error("not a review-replay-report (schemaVersion 1)");
  return saved;
}

const asRecord = (value: unknown): Raw => (isRecord(value) ? value : {});

// The review result the model submitted: the last accepted submission of a review phase in the run summary
// (coordinator/README.md "Ended-run output"; coordinator/run-summary.ts), unwrapped from a `report` member.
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
  const body = asRecord(asRecord(last).report ?? last);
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
  const items: ScoredItem[] = [
    ...findings.map(({ title, path, body }) => ({
      source: "finding" as const,
      text: `${title} (${path}): ${body}`,
    })),
    ...toCheck.map((text) => ({ source: "to-check" as const, text })),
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
    review: { findings, criteria, gate: runRecordReview },
    toCheck,
    commands,
    seconds,
    defects: scoreDefects(defects, items),
  };
}

export interface ComparisonRow {
  repository: string;
  number: number;
  /** Set when the pull request has no replayed entry on both sides. */
  unpaired?: string;
  newlyFound: string[];
  lost: string[];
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

export function formatComparison(rows: readonly ComparisonRow[]): string {
  return rows
    .map((row) => {
      const name = `${row.repository}#${row.number}`;
      if (row.unpaired) return `${name}: ${row.unpaired}`;
      return [
        name,
        `  defects newly found: ${list(row.newlyFound)}`,
        `  defects lost: ${list(row.lost)}`,
        `  commands ${signed(row.commandsChange)}, seconds ${signed(row.secondsChange)}, findings ${signed(row.findingsChange)}`,
      ].join("\n");
    })
    .join("\n");
}
