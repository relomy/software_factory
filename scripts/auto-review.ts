// The automatic post-PR review, for the factory_ops receiver workflow, which runs it from this checkout
// (docs/ci.md, "Forwarded requests"): a Review run after each Implement run that publishes a pull request.
//
//   node scripts/auto-review.ts plan <run-record-file>      prints `owner/repo#PR`, or nothing when there is none to review
//   node scripts/auto-review.ts start <owner/repo#PR>       appends `started` just before the Review run
//   node scripts/auto-review.ts record <owner/repo#PR> <outcome> [<review-record-file>]
//   node scripts/auto-review.ts repoName <owner/repo>       exits 0 when the name is well formed
//
// A run record file holds the record's JSON or the job output line `run-record=<json>`. The ledger is append-only
// JSONL on the factory host: `$FACTORY_AUTO_REVIEW_LEDGER`, else
// `~/.local/share/software-factory/auto-review-ledger.jsonl`. One `started` row per review, then one outcome row.
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRepositoryName } from "./repository-name.ts";

type Row = Record<string, unknown>;
type Environment = Record<string, string | undefined>;

export function ledgerPath(env: Environment) {
  return (
    env.FACTORY_AUTO_REVIEW_LEDGER ||
    join(homedir(), ".local/share/software-factory/auto-review-ledger.jsonl")
  );
}

function readRows(path: string): Row[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Row);
}

function append(path: string, row: Row) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`);
}

const PULL_REQUEST = /^([^#\s]+)#([1-9][0-9]{0,8})$/u;

function parseTarget(target: string) {
  const match = PULL_REQUEST.exec(target);
  if (!match || !isRepositoryName(match[1] as string))
    throw new Error(`Not an owner/repo#PR: ${target}`);
  return target;
}

/** The record's object: raw JSON or the `run-record=` job output line. An empty text is `null`. */
export function parseRunRecord(text: string): Row | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const json = trimmed.startsWith("run-record=")
    ? trimmed.slice("run-record=".length)
    : trimmed;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("The run record is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("The run record is not an object");
  return value as Row;
}

/** The `owner/repo#PR` to review, or null (with a warning for an empty record) when nothing is planned. */
export function planReview(
  recordText: string,
  ledger: Row[],
): { target: string | null; warning?: string } {
  const record = parseRunRecord(recordText);
  if (!record) return { target: null, warning: "The run record is empty" };
  if (record.schema !== 2) throw new Error("The run record is not schema 2");
  const repository = (record.target as Row | undefined)?.repository;
  const pullRequest = record.pullRequest;
  if (pullRequest === null) return { target: null };
  if (
    typeof repository !== "string" ||
    !isRepositoryName(repository) ||
    typeof pullRequest !== "number" ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest < 1
  )
    throw new Error("The run record is malformed");
  const planned = `${repository}#${pullRequest}`;
  return ledger.some((row) => row.target === planned)
    ? { target: null }
    : { target: planned };
}

const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

export function runAutoReview(
  args: string[],
  {
    env,
    now = () => Date.now(),
    readFile = (path) => readFileSync(path, "utf8"),
    write,
    writeError,
  }: {
    env: Environment;
    now?: () => number;
    readFile?: (path: string) => string;
    write: (text: string) => void;
    writeError: (text: string) => void;
  },
) {
  const [command, first, second, third] = args;
  const ledger = ledgerPath(env);
  try {
    if (command === "repoName") {
      if (!first || !isRepositoryName(first)) {
        writeError(`Not an owner/repo: ${first ?? ""}\n`);
        return 1;
      }
      return 0;
    }
    if (command === "plan" && first) {
      const { target, warning } = planReview(readFile(first), readRows(ledger));
      if (warning) writeError(`warning: ${warning}\n`);
      if (target) write(`${target}\n`);
      return 0;
    }
    if (command === "start" && first) {
      append(ledger, {
        target: parseTarget(first),
        event: "started",
        at: new Date(now()).toISOString(),
      });
      return 0;
    }
    if (command === "record" && first && second) {
      const target = parseTarget(first);
      const started = readRows(ledger).findLast(
        (row) => row.target === target && row.event === "started",
      );
      if (!started || typeof started.at !== "string") {
        writeError(`warning: no started row for ${target}; nothing recorded\n`);
        return 0;
      }
      let record: Row | null = null;
      if (third) {
        try {
          record = parseRunRecord(readFile(third));
        } catch {
          writeError("warning: the review record is unreadable\n");
        }
      }
      const gate =
        record?.review && typeof record.review === "object"
          ? (record.review as Row)
          : null;
      const findings = count(record?.findings);
      const fixed = count(record?.fixed);
      if (findings === null || fixed === null)
        writeError(
          "warning: the review record has no findings or fixed count\n",
        );
      append(ledger, {
        target,
        event: "outcome",
        at: new Date(now()).toISOString(),
        outcome: second,
        durationSeconds: Math.max(
          0,
          Math.round((now() - Date.parse(started.at)) / 1000),
        ),
        requiredUnresolved: count(gate?.requiredUnresolved),
        optionalDeclined: count(gate?.optionalDeclined),
        findings,
        fixed,
      });
      return 0;
    }
  } catch (error) {
    writeError(`${error instanceof Error ? error.message : "failed"}\n`);
    return 1;
  }
  writeError(
    "Usage: node scripts/auto-review.ts plan <record-file> | start <owner/repo#PR> | record <owner/repo#PR> <outcome> [<record-file>] | repoName <owner/repo>\n",
  );
  return 2;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runAutoReview(process.argv.slice(2), {
    env: process.env,
    write: (text) => process.stdout.write(text),
    writeError: (text) => process.stderr.write(text),
  });
}
