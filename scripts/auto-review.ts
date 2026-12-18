import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  RUN_RECORD_SCHEMA,
  runRecordOutputJson,
  type RunRecord,
  type RunRecordReviewGate,
} from "../coordinator/run-record.ts";
import { isRepositoryName } from "./repository-name.ts";

// The receiver's automatic review (docs/factory-receiver.md). `plan` reads the
// Implement run's record and says whether the receiver starts a Review run;
// `start` writes the ledger's `started` row right before the Review run's
// coordinator call; `record` writes the finished row. The ledger is one
// JSON-lines file, append-only, one line per event.

type JsonRecord = Record<string, unknown>;

export interface PullRequestRef {
  repo: string;
  number: number;
}

const asRecord = (value: unknown): JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
const asCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

const defaultLedger = () =>
  join(
    homedir(),
    ".local",
    "share",
    "software-factory",
    "auto-review",
    "reviews.jsonl",
  );

/** The request's repository, which must be owner/repo. */
export function repoName(repo: unknown) {
  if (typeof repo !== "string" || !isRepositoryName(repo))
    throw new Error(
      `The repository must be owner/repo, not "${String(repo)}".`,
    );
  return repo;
}

/** The request's repository and pull request number, refusing anything else. */
export function pullRequestRef(repo: unknown, number: unknown): PullRequestRef {
  const name = repoName(repo);
  const parsed =
    typeof number === "string" && /^[0-9]+$/.test(number)
      ? Number(number)
      : number;
  const valid = asCount(parsed);
  if (valid === null || valid < 1)
    throw new Error(
      `The pull request number must be a positive integer, not "${String(number)}".`,
    );
  return { repo: name, number: valid };
}

/**
 * The pull request an Implement run published, from its run record as
 * software_factory's `composeRunRecord` writes it (coordinator/run-record.ts,
 * `schema` 2): `operation: "implement"` and `pullRequest`, a number or null
 * when the run published none. The record does not say whether the pull
 * request is new, so the ledger is what keeps a later run that pushes to the
 * same pull request from starting a second review. An empty record (the
 * writer can fail) warns and plans nothing; a record of any other shape
 * throws: a quiet skip would hide a schema change.
 */
export function publishedPullRequest(
  recordText: string,
  warn: (message: string) => void = console.warn,
) {
  if (recordText.trim() === "") {
    warn(
      "The Implement run wrote no run record, so no automatic review is planned.",
    );
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(runRecordOutputJson(recordText));
  } catch {
    throw new Error(
      "The Implement run's record is not JSON, so the automatic review cannot be planned.",
    );
  }
  // The shape check below is what makes the cast safe; the other fields are not read.
  const record = asRecord(parsed) as Partial<RunRecord>;
  const number = record.pullRequest;
  const expected =
    record.schema === RUN_RECORD_SCHEMA &&
    record.operation === "implement" &&
    (number === null || (asCount(number) !== null && (number as number) >= 1));
  if (!expected)
    throw new Error(
      "The Implement run's record does not have the expected shape (schema 2, operation implement, pullRequest a number or null).",
    );
  return number === null ? undefined : (number as number);
}

/**
 * Whether the Implement run's record, as `composeRunRecord` writes it
 * (coordinator/run-record.ts, `status`), says it ended `needs-human`: the run
 * needs the owner, so no review is planned, whatever its stop category.
 */
export function needsOwner(recordText: string) {
  try {
    return (
      asRecord(JSON.parse(runRecordOutputJson(recordText))).status ===
      "needs-human"
    );
  } catch {
    return false;
  }
}

export function readLedger(path: string): JsonRecord[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const rows: JsonRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(asRecord(JSON.parse(line)));
    } catch {
      // A torn line must not stop later reviews.
    }
  }
  return rows;
}

function append(path: string, row: JsonRecord) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`);
}

const rowsFor = (ledger: string, { repo, number }: PullRequestRef) =>
  readLedger(ledger).filter((row) => row.repo === repo && row.pr === number);

/**
 * The pull request to review, or undefined. A pull request with any ledger row,
 * finished or not, is never planned again: a failed review is not retried.
 */
export function plan(input: {
  repo: string;
  record: string;
  ledger: string;
  warn?: (message: string) => void;
}) {
  if (needsOwner(input.record)) return undefined;
  const number = publishedPullRequest(input.record, input.warn);
  if (number === undefined) return undefined;
  const ref = pullRequestRef(input.repo, number);
  return rowsFor(input.ledger, ref).length > 0 ? undefined : ref;
}

/** Writes the `started` row; call it immediately before the review's coordinator call. */
export function start(input: {
  ref: PullRequestRef;
  ledger: string;
  now: Date;
}) {
  append(input.ledger, {
    repo: input.ref.repo,
    pr: input.ref.number,
    event: "started",
    startedAt: input.now.toISOString(),
  });
}

/** The review gate's counts from the Review run's record, each null when the record holds no gate or no count. */
function gateOf(recordText: string) {
  let review: RunRecord["review"] | undefined;
  try {
    review = (
      asRecord(
        JSON.parse(runRecordOutputJson(recordText)),
      ) as Partial<RunRecord>
    ).review;
  } catch {
    review = undefined;
  }
  // `unknown` and `not-reviewed` are strings; only a saved gate is an object.
  const gate: Partial<RunRecordReviewGate> =
    typeof review === "object" && review !== null ? review : {};
  return {
    requiredUnresolved: asCount(gate.requiredUnresolved),
    optionalDeclined: asCount(gate.optionalDeclined),
    inferredDeferred: asCount(gate.inferredDeferred),
    held: typeof gate.held === "boolean" ? gate.held : null,
    findings: asCount(gate.findings),
    fixed: asCount(gate.fixed),
  };
}

export interface FinishInput {
  ref: PullRequestRef;
  ledger: string;
  now: Date;
  outcome: string;
  record: string;
  warn?: (message: string) => void;
}

export function finish(input: FinishInput) {
  const started = rowsFor(input.ledger, input.ref)
    .reverse()
    .find((row) => row.event === "started");
  if (typeof started?.startedAt !== "string")
    throw new Error(
      `The ledger has no started row for ${input.ref.repo}#${input.ref.number}.`,
    );
  const gate = gateOf(input.record);
  if (Object.values(gate).includes(null))
    (input.warn ?? console.warn)(
      `The review's run record has no review gate counts; recording them as null (outcome ${input.outcome}).`,
    );
  const row = {
    repo: input.ref.repo,
    pr: input.ref.number,
    event: "finished",
    startedAt: started.startedAt,
    endedAt: input.now.toISOString(),
    durationMs: Math.max(
      0,
      input.now.getTime() - Date.parse(started.startedAt),
    ),
    outcome: input.outcome,
    ...gate,
  };
  append(input.ledger, row);
  return row;
}

type Command = (env: NodeJS.ProcessEnv, ledger: string, now: Date) => void;

const commands: Record<string, Command> = {
  plan(env, ledger) {
    const ref = plan({
      repo: repoName(env.TARGET_REPO),
      record: env.IMPLEMENT_RECORD ?? "",
      ledger,
      warn: (message) => console.log(`::warning::${message}`),
    });
    if (env.GITHUB_OUTPUT)
      appendFileSync(env.GITHUB_OUTPUT, `pr=${ref?.number ?? ""}\n`);
    const record = env.IMPLEMENT_RECORD ?? "";
    console.log(
      ref === undefined
        ? needsOwner(record)
          ? "No automatic review: the run needs the owner."
          : "No automatic review: no new pull request."
        : `Planned the automatic review of ${ref.repo}#${ref.number}.`,
    );
  },
  start(env, ledger, now) {
    start({
      ref: pullRequestRef(env.TARGET_REPO, env.REVIEW_PR),
      ledger,
      now,
    });
  },
  record(env, ledger, now) {
    const ref = pullRequestRef(env.TARGET_REPO, env.REVIEW_PR);
    // A failed start leaves no row; its own error stays the visible one.
    if (!rowsFor(ledger, ref).some((row) => row.event === "started")) {
      console.log(
        `::warning::The ledger has no started row for ${ref.repo}#${ref.number}; nothing recorded.`,
      );
      return;
    }
    const row = finish({
      ref,
      ledger,
      now,
      outcome: env.REVIEW_OUTCOME || "unknown",
      record: env.REVIEW_RECORD ?? "",
      warn: (message) => console.log(`::warning::${message}`),
    });
    console.log(JSON.stringify(row));
  },
};

export function main(argv: string[], env: NodeJS.ProcessEnv) {
  const command = Object.hasOwn(commands, argv[0] ?? "")
    ? commands[argv[0]!]
    : undefined;
  if (!command)
    throw new Error(`usage: auto-review.ts ${Object.keys(commands).join("|")}`);
  command(env, env.AUTO_REVIEW_LEDGER || defaultLedger(), new Date());
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), process.env);
}
