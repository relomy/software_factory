// The run record: what an ended Implement, Review, Explore or `update-branch` run did, as closed, versioned facts composed
// from the saved record only (GLOSSARY.md "Run record"). An Implement, Review or Explore run puts it in the `runRecord` of
// the CLI summary and, unless it is a review replay, in a fenced JSON block in the ended-run report comment (the Explore
// report comment for Explore). The factory_ops receiver exposes it as a job output (relomy/factory_ops#148), the only
// place an `update-branch` record goes. Every value is a number, a boolean or a string that
// matched a closed pattern: no model text, error string, path or check output can enter it, so no issue comment or model
// summary can forge or alter one.
import { UPDATE_BRANCH_OUTCOMES, executionRun } from "./execution-run.ts";
import { savedActivityTarget } from "./activity.ts";
import { isStopCode, stopCodeOf } from "./stop-code.ts";
import {
  readRunOutcome,
  SAVED_STATUSES,
  stopCategoryOf,
  stopCategoryOfExitCode,
  STOP_CODE_CATEGORY,
} from "./run-outcome-read.ts";
import { sumUsage, type TokenUsage } from "./model-usage.ts";
import type { SavedStatus, StopCategory } from "./run-outcome-read.ts";
import { replayFacts } from "./replay-facts.ts";
import type { NormalisedReviewGate } from "./review-gate.ts";
import type { RunTiming } from "./run-timing.ts";
import { readReview } from "./saved-review.ts";

/** The schema of the record; it changes only when a field is removed or its meaning changes. 2: `cost` is the token
 * usage per phase and for the run, where 1 had the string `not-reported` (#1084). */
export const RUN_RECORD_SCHEMA = 2;

/** Every record's marker opens with this prefix, followed by the run it describes. */
export const RUN_RECORD_MARKER_PREFIX = "software-factory-run-record:";

export type RunRecordOperation =
  | "implement"
  | "review"
  | "explore"
  | "update-branch";

export { UPDATE_BRANCH_OUTCOMES };
export type UpdateBranchOutcome = (typeof UPDATE_BRANCH_OUTCOMES)[number];

/** What the review gate saved (#69): the counts the pull request is held on. `unknown` is a review whose result was
 * unreadable; `not-reviewed` is a run that saved no gate. */
export type RunRecordReview = "unknown" | "not-reviewed" | RunRecordReviewGate;

/** The gate as a record holds it. `findings`, `fixed` and `fixes` are `null` (unknown, not zero) in a record saved
 * before they were kept; a review that submitted no findings has `0` for the first two. */
export type RunRecordReviewGate = NormalisedReviewGate;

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

/** Token numbers for a phase or the run; `not-reported` when no session gave them. There is no dollar figure: the
 * factory runs on a subscription. */
export type RunRecordTokens = TokenUsage | "not-reported";

export interface RunRecordPhaseCost {
  name: string;
  attempt: number | null;
  tokens: RunRecordTokens;
}

export interface RunRecordCost {
  /** The sum of the phases that reported; `peakContext` is the largest of theirs. A phase that did not report adds
   * nothing, and its own entry says so. */
  run: RunRecordTokens;
  phases: RunRecordPhaseCost[];
}

const WORKSPACES = ["fresh", "reused"] as const;

const CORRECTION_TURN_KINDS = [
  "pr-text",
  "invalid-result",
  "uncommitted",
  "extra",
] as const;
export type CorrectionTurnKind = (typeof CORRECTION_TURN_KINDS)[number];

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
  /** Whole seconds from the request label to the coordinator's start; null when no label event applies, as in an
   * automatic Review, or it could not be read (#1072). */
  queuedSeconds: number | null;
  /** Whole seconds from the coordinator's start to the run's recorded end, before its report is posted and its workspace
   * cleaned up; null in an `update-branch` run. */
  runSeconds: number | null;
  /** A phase's `correctionTurn` is why it was resumed for one; a phase with none has no such field. */
  phases: {
    name: string;
    attempt: number | null;
    seconds: number | null;
    correctionTurn?: CorrectionTurnKind;
  }[];
  startingRevision: string | null;
  modelRequested: { provider: string; model: string } | null;
  modelResolved: string;
  cost: RunRecordCost;
  automaticRetries: { phase: string; attempt: number | null; cause: string }[];
  /** Whether the run created its task worktree (`fresh`) or opened one an earlier attempt left (`reused`); null when
   * the run recorded neither (#1063). */
  workspace: "fresh" | "reused" | null;
  /** Present only on an `update-branch` run. `conflictResolved` is true when the merge that was pushed resolved a
   * conflict, so a Review of the new head can be requested; a conflict that was not pushed is `false`. */
  updateBranch?: { conflictResolved: boolean; outcome: UpdateBranchOutcome };
  /** Present, and `true`, only on a review replay (`review --replay`); a normal run has no such field. */
  replay?: true;
  /** The `--head` a replay was given; absent when it reviewed the pull request's recorded head. */
  replayHead?: string;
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

// A saved usage as a typed one, or null when any field is not a count.
function savedUsage(saved: SavedObject): TokenUsage | null {
  const input = count(saved.input);
  const output = count(saved.output);
  const cacheRead = count(saved.cacheRead);
  const cacheWrite = count(saved.cacheWrite);
  const peakContext = count(saved.peakContext);
  return input === null ||
    output === null ||
    cacheRead === null ||
    cacheWrite === null ||
    peakContext === null
    ? null
    : { input, output, cacheRead, cacheWrite, peakContext };
}

// The usage a phase's saved sessions gave, summed; not reported when it saved none or any of its
// sessions gave none, which a later turn that ended without returning also leaves (`markLostTurn`).
function phaseTokens(saved: unknown): RunRecordTokens {
  const sessions = Array.isArray(saved) ? saved.map(asObject) : [];
  const usages = sessions.map((session) => savedUsage(asObject(session.usage)));
  if (!usages.length || usages.includes(null)) return "not-reported";
  // Summing is safe: a resumed turn reuses its session file, which `upsertSession` replaces by path before the phase is
  // saved, and a phase's other sessions are fresh ones with no message in common.
  return sumUsage(usages.flatMap((usage) => (usage ? [usage] : [])));
}

function costOf(phases: RunRecordPhaseCost[]): RunRecordCost {
  const reported = phases.flatMap(({ tokens }) =>
    tokens === "not-reported" ? [] : [tokens],
  );
  return {
    run: reported.length ? sumUsage(reported) : "not-reported",
    phases,
  };
}

function secondsBetween(from: unknown, to: unknown) {
  if (typeof from !== "string" || typeof to !== "string") return null;
  const seconds = (Date.parse(to) - Date.parse(from)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : null;
}

const NO_TIMES = { queuedSeconds: null, runSeconds: null };

// The run's wait and duration, from the times it saved (`run-timing.ts`) and its end.
function timesOf(saved: unknown, endedAt: unknown) {
  const { requestedAt, startedAt } = asObject(saved);
  return {
    queuedSeconds: secondsBetween(requestedAt, startedAt),
    runSeconds: secondsBetween(startedAt, endedAt),
  };
}

function reviewOf(state: SavedObject, unreadable: boolean): RunRecordReview {
  if (unreadable) return "unknown";
  return readReview(state).gate ?? "not-reviewed";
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
  // Absent from a run whose exploration never started and from a record saved before it was kept (#1446).
  const exploration = asObject(state.exploration);
  const phase = { name: "exploration", attempt: 1 };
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
    ...timesOf(state.timing, asObject(state.timing).endedAt),
    phases: [
      {
        ...phase,
        seconds: secondsBetween(exploration.startedAt, exploration.endedAt),
      },
    ],
    ...provenanceOf(state, observations),
    cost: costOf([{ ...phase, tokens: phaseTokens(exploration.sessions) }]),
    automaticRetries: [],
    workspace: null,
  };
}

const UPDATE_BRANCH_END: Readonly<
  Record<
    UpdateBranchOutcome,
    { status: RunRecordStatus; category: StopCategory }
  >
> = {
  "up-to-date": { status: "ended", category: "completed" },
  updated: { status: "ended", category: "completed" },
  "needs-human": { status: "needs-human", category: "human-question" },
  "push-rejected": { status: "needs-human", category: "human-question" },
  "checks-failed": { status: "checks-failed", category: "check-failure" },
};

/** The record of an ended `update-branch` run. A saved record whose outcome is not a closed one reads as a fault. */
function updateBranchRecord(state: SavedObject): RunRecord {
  const saved = asObject(state.updateBranch);
  const outcome = memberOrNull(UPDATE_BRANCH_OUTCOMES, saved.outcome);
  const end = outcome ? UPDATE_BRANCH_END[outcome] : undefined;
  const number = count(state.pullRequest);
  const phases = Array.isArray(state.phases) ? state.phases : [];
  return {
    schema: RUN_RECORD_SCHEMA,
    operation: "update-branch",
    target: {
      repository: closedOrNull(REPOSITORY, state.repo),
      number,
    },
    runId: closedOrNull(ID, state.runId),
    taskId: closedOrNull(ID, state.taskId),
    runNumber: 1,
    status: end?.status ?? "failed",
    explore: null,
    stopCategory: end?.category ?? "factory-fault",
    review: "not-reviewed",
    pullRequest: number,
    ...NO_TIMES,
    phases: phases.map((name) => ({
      name: closedOrNull(SLUG, name) ?? "unknown",
      attempt: 1,
      seconds: null,
    })),
    startingRevision: closedOrNull(REVISION, state.startingCommit),
    modelRequested: null,
    modelResolved: "unknown",
    cost: { run: "not-reported", phases: [] },
    automaticRetries: [],
    workspace: null,
    updateBranch: {
      conflictResolved:
        outcome === "updated" && saved.conflictResolved === true,
      outcome: outcome ?? "needs-human",
    },
  };
}

/** The record of an ended Implement or Review run, or of an Explore run, composed from the saved record only. */
export function composeRunRecord(
  record: unknown,
  { runId }: { runId?: string } = {},
): RunRecord {
  const state = asObject(record);
  if (state.kind === "explore") return exploreRecord(state);
  if (state.kind === "update-branch") return updateBranchRecord(state);
  const outcome = readRunOutcome(state);
  const taskId = closedOrNull(ID, state.taskId);
  const target = savedActivityTarget(state);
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
      closedOrNull(ID, executionRun(state, taskId ?? undefined).runId),
    taskId,
    runNumber:
      state.runNumber === 2 || state.runNumber === 3 ? state.runNumber : 1,
    status: memberOrNull(SAVED_STATUSES, state.status),
    explore: null,
    stopCategory: stopCategoryOf(outcome),
    review: reviewOf(state, Boolean(unreadable)),
    pullRequest,
    ...timesOf(state.timing, state.finishedAt),
    phases: history.map((entry) => {
      const correctionTurn = memberOrNull(
        CORRECTION_TURN_KINDS,
        asObject(entry.correctionTurn).kind,
      );
      return {
        name: closedOrNull(SLUG, entry.phase) ?? "unknown",
        attempt: count(entry.attempt),
        seconds: secondsBetween(entry.at, entry.completedAt),
        ...(correctionTurn ? { correctionTurn } : {}),
      };
    }),
    ...provenanceOf(state, observations),
    cost: costOf(
      history.map((entry) => ({
        name: closedOrNull(SLUG, entry.phase) ?? "unknown",
        attempt: count(entry.attempt),
        tokens: phaseTokens(entry.modelCommands),
      })),
    ),
    automaticRetries: retries.map((retry) => ({
      phase: closedOrNull(SLUG, retry.phase) ?? "unknown",
      attempt: count(retry.attempt),
      cause: closedOrNull(SLUG, retry.cause) ?? "unknown",
    })),
    workspace: memberOrNull(WORKSPACES, asObject(state.workspace).kind),
    ...replayFacts(state.replay, closedOrNull(REVISION, state.replayHead)),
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
 * the parsed request, the exit code, the closed stop code of the error that ended it and the run's times say, and nothing
 * more. */
export function fallbackRunRecord(
  request: RunRequest,
  exitCode: number,
  error?: unknown,
  timing?: RunTiming & { endedAt: string },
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
    ...(request.operation === "update-branch"
      ? NO_TIMES
      : timesOf(timing, timing?.endedAt)),
    phases: [],
    startingRevision: null,
    modelRequested: null,
    modelResolved: "unknown",
    cost: { run: "not-reported", phases: [] },
    automaticRetries: [],
    workspace: null,
  };
}

/** The name of the job output that carries a record: its line is `run-record=<json>`. */
export const RUN_RECORD_OUTPUT_PREFIX = "run-record=";

/** The record as the single line a job output carries. */
export function runRecordOutputLine(record: RunRecord) {
  return `${RUN_RECORD_OUTPUT_PREFIX}${JSON.stringify(record)}`;
}

/** The JSON a record's output line or output value holds: the text without the output name when it has one. */
export function runRecordOutputJson(text: string) {
  const trimmed = text.trim();
  return trimmed.startsWith(RUN_RECORD_OUTPUT_PREFIX)
    ? trimmed.slice(RUN_RECORD_OUTPUT_PREFIX.length)
    : trimmed;
}
