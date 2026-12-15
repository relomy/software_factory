// The run record: what an ended Implement, Review or Explore run did, as closed, versioned facts composed from the saved
// record only (GLOSSARY.md "Run record"). It is a fenced JSON block in the ended-run report comment (the Explore report
// comment for Explore) and the `runRecord` of the CLI summary; the factory_ops receiver exposes it as a job output
// (relomy/factory_ops#148). Every value is a number, a boolean or a string that
// matched a closed pattern: no model text, error string, path or check output can enter it, so no issue comment or model
// summary can forge or alter one.
import { executionRun } from "./execution-run.ts";
import { savedActivityTarget } from "./activity.ts";
import { isStopCode, stopCodeOf } from "./stop-code.ts";
import {
  readRunOutcome,
  SAVED_STATUSES,
  stopCategoryOf,
  stopCategoryOfExitCode,
  STOP_CODE_CATEGORY,
} from "./run-outcome-read.ts";
import type { SavedStatus, StopCategory } from "./run-outcome-read.ts";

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

/** The status a record names: one a saved record holds, or `ended` for an Explore run that ended normally. */
export type RunRecordStatus = SavedStatus | "ended";

// What a finished investigation names as its result.
export const EXPLORE_OUTCOMES = ["complete", "inconclusive"] as const;
export type ExploreOutcome = (typeof EXPLORE_OUTCOMES)[number];

// Why an Explore run ended: normally, by its deadline or an interrupt, by a refusal of the request's `Model:` entry, or
// by a failure in the stage it was in (the publication stage's failure is no reason, since the investigation had ended
// normally).
export const EXPLORE_TERMINATIONS = [
  "normal",
  "deadline",
  "interrupted",
  "repository-initialization-failure",
  "context-loading-failure",
  "model-refused",
  "execution-failure",
] as const;
export type ExploreTermination = (typeof EXPLORE_TERMINATIONS)[number];

const WORKSPACES = ["fresh", "reused"] as const;

export interface RunRecord {
  schema: typeof RUN_RECORD_SCHEMA;
  operation: RunRecordOperation | null;
  target: { repository: string | null; number: number | null };
  runId: string | null;
  taskId: string | null;
  runNumber: number;
  status: RunRecordStatus | null;
  explore: {
    outcome: ExploreOutcome | null;
    terminationReason: ExploreTermination | null;
  } | null;
  stopCategory: StopCategory;
  review: RunRecordReview;
  pullRequest: number | null;
  phases: { name: string; attempt: number | null; seconds: number | null }[];
  startingRevision: string | null;
  modelRequested: { provider: string; model: string } | null;
  modelResolved: string;
  cost: "not-reported";
  automaticRetries: { phase: string; attempt: number | null; cause: string }[];
  /** Whether the run created its task worktree (`fresh`) or opened one an earlier attempt left (`reused`); null when
   * the run recorded neither (#1063). */
  workspace: "fresh" | "reused" | null;
}

type SavedObject = Record<string, unknown>;

const SLUG = /^[a-z][a-z0-9-]{0,39}$/u;
const ID = /^[A-Za-z0-9._-]{1,100}$/u;
const MODEL = /^[A-Za-z0-9._:/-]{1,80}$/u;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/u;
const REVISION = /^[0-9a-f]{7,64}$/u;

const asObject = (value: unknown): SavedObject =>
  typeof value === "object" && value !== null ? (value as SavedObject) : {};
// A saved string that matches a closed pattern, else null.
const closedOrNull = (pattern: RegExp, value: unknown) =>
  typeof value === "string" && pattern.test(value) ? value : null;
// A saved string that is one of the closed members, else null.
const memberOrNull = <Member extends string>(
  members: readonly Member[],
  value: unknown,
): Member | null => members.find((member) => member === value) ?? null;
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

function reviewOf(state: SavedObject, unreadable: boolean): RunRecordReview {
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
    const name = status === "known" ? closedOrNull(MODEL, model) : null;
    if (name) return name;
  }
  return "unknown";
}

function requestedModel(selection: unknown) {
  const { provider, model } = asObject(selection);
  const closedProvider = closedOrNull(SLUG, provider);
  const closedModel = closedOrNull(MODEL, model);
  return closedProvider && closedModel
    ? { provider: closedProvider, model: closedModel }
    : null;
}

// Where a run started and which model ran it, the same for an Explore run and an Implement or Review run.
function provenanceOf(state: SavedObject, observations: unknown[]) {
  return {
    startingRevision: closedOrNull(REVISION, state.startingCommit),
    modelRequested: requestedModel(
      asObject(state.executionConfig).modelSelection,
    ),
    modelResolved: resolvedModel(observations),
    cost: "not-reported" as const,
  };
}

/** The record of an ended Explore run, from its saved record. A run that ended normally is `completed`, `inconclusive`
 * included (the outcome field says so); a deadline is a timeout, and any other end carries the stop code of the error
 * that ended it. */
function exploreRecord(state: SavedObject): RunRecord {
  const termination = memberOrNull(
    EXPLORE_TERMINATIONS,
    state.terminationReason,
  );
  const normal = termination === "normal";
  const category: StopCategory = normal
    ? "completed"
    : termination === "deadline"
      ? "timeout"
      : STOP_CODE_CATEGORY[
          isStopCode(state.stopCode) ? state.stopCode : "fault"
        ];
  const observations = Array.isArray(state.modelObservations)
    ? state.modelObservations
    : [];
  return {
    schema: RUN_RECORD_SCHEMA,
    operation: "explore",
    target: {
      repository: closedOrNull(REPOSITORY, state.repo),
      number: count(state.issue),
    },
    runId: closedOrNull(ID, state.runId),
    taskId: closedOrNull(ID, state.taskId),
    runNumber: 1,
    status: normal ? "ended" : "failed",
    explore: {
      outcome: memberOrNull(EXPLORE_OUTCOMES, state.investigationOutcome),
      terminationReason: termination,
    },
    stopCategory: category,
    review: "not-reviewed",
    pullRequest: null,
    phases: [{ name: "exploration", attempt: 1, seconds: null }],
    ...provenanceOf(state, observations),
    automaticRetries: [],
    workspace: null,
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
  const taskId = closedOrNull(ID, state.taskId);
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
      repository: closedOrNull(REPOSITORY, target?.repo),
      number: count(target?.number),
    },
    runId:
      closedOrNull(ID, runId) ??
      closedOrNull(ID, executionRun(state as never, taskId ?? undefined).runId),
    taskId,
    runNumber:
      state.runNumber === 2 || state.runNumber === 3 ? state.runNumber : 1,
    status: memberOrNull(SAVED_STATUSES, state.status),
    explore: null,
    stopCategory: stopCategoryOf(outcome),
    review: reviewOf(state, Boolean(unreadable)),
    pullRequest,
    phases: history.map((entry) => ({
      name: closedOrNull(SLUG, entry.phase) ?? "unknown",
      attempt: count(entry.attempt),
      seconds: secondsBetween(entry.at, entry.completedAt),
    })),
    ...provenanceOf(state, observations),
    automaticRetries: retries.map((retry) => ({
      phase: closedOrNull(SLUG, retry.phase) ?? "unknown",
      attempt: count(retry.attempt),
      cause: closedOrNull(SLUG, retry.cause) ?? "unknown",
    })),
    workspace: memberOrNull(WORKSPACES, asObject(state.workspace).kind),
  };
}

/** What the CLI's parsed request says of the run it started; a field the request does not say is null. */
export interface RunRequest {
  operation: RunRecordOperation | null;
  repository: string | null;
  number: number | null;
  taskId: string | null;
}

/** The record of a run that ended before the engine saved anything to read: a refusal, a 403, a crash. It names what
 * the parsed request, the exit code and the closed stop code of the error that ended it say, and nothing more. */
export function fallbackRunRecord(
  request: RunRequest,
  exitCode: number,
  error?: unknown,
): RunRecord {
  return {
    schema: RUN_RECORD_SCHEMA,
    operation: request.operation,
    target: {
      repository: closedOrNull(REPOSITORY, request.repository),
      number: count(request.number),
    },
    runId: null,
    taskId: closedOrNull(ID, request.taskId),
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
    workspace: null,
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

// The record closes its report, alone or inside the last collapsed section, so only a block that ends the body counts: text above it, whatever it says, is not one.
const BLOCK = new RegExp(
  `^<!-- ${RUN_RECORD_MARKER_PREFIX}[A-Za-z0-9._-]+ -->\\n### Run record\\n\\n\`\`\`json\\n([^\`]*)\\n\`\`\`(?:\\n\\n</details>)?\\n?$`,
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
