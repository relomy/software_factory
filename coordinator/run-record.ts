// The run record: what an ended Implement, Review or Explore run did, as closed, versioned facts composed from the saved
// record only (GLOSSARY.md "Run record"). It is a fenced JSON block in the ended-run report comment (the Explore report
// comment for Explore) and the `runRecord` of the CLI summary; the factory_ops receiver exposes it as a job output
// (relomy/factory_ops#148). Every value is a number, a boolean or a string that
// matched a closed pattern: no model text, error string, path or check output can enter it, so no issue comment or model
// summary can forge or alter one.
import { executionRun } from "./execution-run.ts";
import { savedActivityTarget } from "./activity.ts";
import { stopCodeOf } from "./stop-code.ts";
import {
  readRunOutcome,
  stopCategoryOf,
  stopCategoryOfExitCode,
  STOP_CODE_CATEGORY,
} from "./run-outcome-read.ts";
import type { StopCategory } from "./run-outcome-read.ts";

/** The schema of the record; it changes only when a field is removed or its meaning changes. */
export const RUN_RECORD_SCHEMA = 1;

/** Every record's marker opens with this prefix, followed by the run it describes. */
export const RUN_RECORD_MARKER_PREFIX = "software-factory-run-record:";

export type RunRecordOperation = "implement" | "review" | "explore";

/** What the review gate saved (#69): the counts the pull request is held on. `unknown` is a review whose result was
 * unreadable; `not-reviewed` is a run that saved no gate. */
export type RunRecordReview =
  | "unknown"
  | "not-reviewed"
  | {
      requiredUnresolved: number;
      optionalDeclined: number;
      inferredDeferred: number;
      held: boolean;
    };

export interface RunRecord {
  schema: typeof RUN_RECORD_SCHEMA;
  operation: RunRecordOperation | null;
  target: { repository: string | null; number: number | null };
  runId: string | null;
  taskId: string | null;
  runNumber: number;
  status: string | null;
  explore: { outcome: string | null; terminationReason: string | null } | null;
  stopCategory: StopCategory;
  review: RunRecordReview;
  pullRequest: number | null;
  phases: { name: string; attempt: number | null; seconds: number | null }[];
  startingRevision: string | null;
  modelRequested: { provider: string; model: string } | null;
  modelResolved: string;
  cost: "not-reported";
  automaticRetries: { phase: string; attempt: number | null; cause: string }[];
}

type Unknown = Record<string, unknown>;

const SLUG = /^[a-z][a-z0-9-]{0,39}$/u;
const ID = /^[A-Za-z0-9._-]{1,100}$/u;
const MODEL = /^[A-Za-z0-9._:/-]{1,80}$/u;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/u;
const REVISION = /^[0-9a-f]{7,64}$/u;

const asObject = (value: unknown): Unknown =>
  typeof value === "object" && value !== null ? (value as Unknown) : {};
const matching = (pattern: RegExp, value: unknown) =>
  typeof value === "string" && pattern.test(value) ? value : null;
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
const countOr0 = (value: unknown) => count(value) ?? 0;

function secondsBetween(from: unknown, to: unknown) {
  if (typeof from !== "string" || typeof to !== "string") return null;
  const seconds = (Date.parse(to) - Date.parse(from)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : null;
}

function reviewOf(state: Unknown, unreadable: boolean): RunRecordReview {
  if (unreadable) return "unknown";
  const gate = asObject(state.reviewGate);
  if (typeof gate.held !== "boolean") return "not-reviewed";
  return {
    requiredUnresolved: countOr0(gate.requiredUnresolved),
    optionalDeclined: countOr0(gate.optionalDeclined),
    inferredDeferred: countOr0(gate.inferredDeferred),
    held: gate.held,
  };
}

// The last model a phase's observations name; a model the run never observed is `unknown`.
function resolvedModel(observations: unknown[]): string {
  for (const observation of observations.toReversed()) {
    const { status, model } = asObject(observation);
    const name = status === "known" ? matching(MODEL, model) : null;
    if (name) return name;
  }
  return "unknown";
}

function requestedModel(selection: unknown) {
  const { provider, model } = asObject(selection);
  const closedProvider = matching(SLUG, provider);
  const closedModel = matching(MODEL, model);
  return closedProvider && closedModel
    ? { provider: closedProvider, model: closedModel }
    : null;
}

/** The record of an ended Explore run, from its saved record. A run that ended normally is `completed`, `inconclusive`
 * included (the outcome field says so); a deadline is a timeout, and any other end carries the stop code of the error
 * that ended it. */
function exploreRecord(state: Unknown): RunRecord {
  const termination = matching(SLUG, state.terminationReason);
  const normal = state.terminationReason === "normal";
  const code = state.stopCode;
  const category: StopCategory = normal
    ? "completed"
    : state.terminationReason === "deadline" || code === "timeout"
      ? "timeout"
      : code === "infra-auth"
        ? "infra-auth"
        : code === "refusal"
          ? "refusal"
          : "factory-fault";
  const observations = Array.isArray(state.modelObservations)
    ? state.modelObservations
    : [];
  return {
    schema: RUN_RECORD_SCHEMA,
    operation: "explore",
    target: {
      repository: matching(REPOSITORY, state.repo),
      number: count(state.issue),
    },
    runId: matching(ID, state.runId),
    taskId: matching(ID, state.taskId),
    runNumber: 1,
    status: normal ? "ended" : "failed",
    explore: {
      outcome: matching(SLUG, state.investigationOutcome),
      terminationReason: termination,
    },
    stopCategory: category,
    review: "not-reviewed",
    pullRequest: null,
    phases: [{ name: "exploration", attempt: 1, seconds: null }],
    startingRevision: matching(REVISION, state.startingCommit),
    modelRequested: requestedModel(
      asObject(state.executionConfig).modelSelection,
    ),
    modelResolved: resolvedModel(observations),
    cost: "not-reported",
    automaticRetries: [],
  };
}

/** The record of an ended Implement or Review run, or of an Explore run, composed from the saved record only. */
export function composeRunRecord(
  record: unknown,
  { runId }: { runId?: string } = {},
): RunRecord {
  const state = asObject(record);
  if (state.kind === "explore") return exploreRecord(state);
  const outcome = readRunOutcome(state);
  const taskId = matching(ID, state.taskId);
  const target = savedActivityTarget(
    state as Parameters<typeof savedActivityTarget>[0],
  );
  const history = (Array.isArray(state.history) ? state.history : []).map(
    asObject,
  );
  const observations = history.flatMap((entry): unknown[] =>
    Array.isArray(entry.modelObservations)
      ? (entry.modelObservations as unknown[])
      : [],
  );
  const retries = Array.isArray(state.automaticRetries)
    ? state.automaticRetries.map(asObject)
    : [];
  const unreadable =
    outcome.status === "human-review" && outcome.unreadableReview;
  const pullRequest = count(
    asObject(asObject(state.publication).pullRequest).number,
  );
  return {
    schema: RUN_RECORD_SCHEMA,
    operation: state.pullRequestReview ? "review" : "implement",
    target: {
      repository: matching(REPOSITORY, target?.repo),
      number: count(target?.number),
    },
    runId:
      matching(ID, runId) ??
      matching(ID, executionRun(state as never, taskId ?? undefined).runId),
    taskId,
    runNumber:
      state.runNumber === 2 || state.runNumber === 3 ? state.runNumber : 1,
    status: matching(SLUG, state.status),
    explore: null,
    stopCategory: stopCategoryOf(outcome),
    review: reviewOf(state, Boolean(unreadable)),
    pullRequest,
    phases: history.map((entry) => ({
      name: matching(SLUG, entry.phase) ?? "unknown",
      attempt: count(entry.attempt),
      seconds: secondsBetween(entry.at, entry.completedAt),
    })),
    startingRevision: matching(REVISION, state.startingCommit),
    modelRequested: requestedModel(
      asObject(state.executionConfig).modelSelection,
    ),
    modelResolved: resolvedModel(observations),
    cost: "not-reported",
    automaticRetries: retries.map((retry) => ({
      phase: matching(SLUG, retry.phase) ?? "unknown",
      attempt: count(retry.attempt),
      cause: matching(SLUG, retry.cause) ?? "unknown",
    })),
  };
}

/** The record of a run that ended before the engine saved anything to read: a refusal, a 403, a crash. It names what
 * the request line, the exit code and the closed stop code of the error that ended it say, and nothing more. */
export function fallbackRunRecord(
  args: readonly string[],
  exitCode: number,
  error?: unknown,
): RunRecord {
  const operation: RunRecordOperation | null =
    (
      {
        run: "implement",
        review: "review",
        explore: "explore",
      } as Record<string, RunRecordOperation>
    )[args[0] ?? ""] ?? null;
  const flag = operation === "review" ? "--pr" : "--issue";
  const at = args.indexOf(flag);
  const number = /^[1-9][0-9]{0,8}$/u.test(args[at + 1] ?? "")
    ? Number(args[at + 1])
    : null;
  return {
    schema: RUN_RECORD_SCHEMA,
    operation,
    target: { repository: null, number: at === -1 ? null : number },
    runId: null,
    taskId: null,
    runNumber: 1,
    status: null,
    explore: null,
    stopCategory:
      error === undefined
        ? stopCategoryOfExitCode(exitCode)
        : STOP_CODE_CATEGORY[stopCodeOf(error)],
    review: "not-reviewed",
    pullRequest: null,
    phases: [],
    startingRevision: null,
    modelRequested: null,
    modelResolved: "unknown",
    cost: "not-reported",
    automaticRetries: [],
  };
}

/** The marker line of a record: it names the run, so a retry's report carries its own and earlier ones stay unchanged. */
export function runRecordMarker(record: RunRecord) {
  return `<!-- ${RUN_RECORD_MARKER_PREFIX}${record.runId ?? record.taskId ?? "unknown"} -->`;
}

/** The block a report carries: the marker, a heading and the record as fenced JSON. */
export function renderRunRecordBlock(record: RunRecord) {
  return [
    runRecordMarker(record),
    "### Run record",
    "",
    "```json",
    JSON.stringify(record, null, 2),
    "```",
  ].join("\n");
}

/** The record as the single line a job output carries. */
export function runRecordOutputLine(record: RunRecord) {
  return `run-record=${JSON.stringify(record)}`;
}

// The record closes its report, so only a block that ends the body counts: text above it, whatever it says, is not one.
const BLOCK = new RegExp(
  `^<!-- ${RUN_RECORD_MARKER_PREFIX}[A-Za-z0-9._-]+ -->\\n### Run record\\n\\n\`\`\`json\\n([^\`]*)\\n\`\`\`\\n?$`,
  "u",
);

/** The records a report body carries: the one that ends it, in the exact shape `renderRunRecordBlock` writes, or none. */
export function parseRunRecords(body: string): RunRecord[] {
  const start = body.lastIndexOf(`<!-- ${RUN_RECORD_MARKER_PREFIX}`);
  const match = start === -1 ? null : BLOCK.exec(body.slice(start));
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1]!) as RunRecord;
    return parsed.schema === RUN_RECORD_SCHEMA ? [parsed] : [];
  } catch {
    return [];
  }
}
