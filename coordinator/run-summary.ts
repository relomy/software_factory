// The per-run machine-readable summary (#1094): one file per run id in the run's diagnostics folder, joining what an
// investigation otherwise rebuilds by hand: each phase attempt's session files, boundaries, tool-call counts, model
// commands, token usage and submissions (what the model sent, read from the transcripts). Built from the saved run
// state and the sessions it names; best effort.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { isAbsolute, relative } from "node:path";
import type { ModelCommandsRecord } from "./model-commands.ts";
import { sumUsage, type TokenUsage } from "./model-usage.ts";
import { replayFacts } from "./replay-facts.ts";
import { readRunOutcome } from "./run-outcome-read.ts";

export type SessionStatus = "ok" | "partial" | "unavailable";

export interface PhaseSummary {
  kind: string;
  attempt: number;
  startedAt: string | null;
  endedAt: string | null;
  /** True when the phase has no end time, recorded an error or never submitted a result. */
  incomplete: boolean;
  sessions: string[];
  sessionStatus: SessionStatus;
  /** Claude tool calls by tool name; `null` when no session of the phase was counted (see `toolCallsUnavailable`). */
  toolCalls: Record<string, number> | null;
  /** Why some session's calls are not in `toolCalls`: `codex` (its sessions are not counted), `session-unavailable`
   * (no Claude session could be read), `no-session` (the phase has none), or `null` when every session was counted.
   * `{}` with `null` here means the model made no calls. */
  toolCallsUnavailable: "codex" | "session-unavailable" | "no-session" | null;
  modelCommands: ModelCommandsRecord[];
  usage: TokenUsage | null;
  /** Every submission attempt in the transcripts, in order; never the runner's rebuilt result. */
  submissions: Submissions;
  /** A pull request review's result as the runner built it from its turns (ADR 0019), which has no schema-enforced
   * submission in the transcript to read it from. Absent for every other phase. */
  builtReview?: Record<string, unknown>;
}

/** The summary's field layout. Renaming or removing a field, or changing a value's shape, bumps it. */
export const RUN_SUMMARY_SCHEMA_VERSION = 1;

export type SummaryOperation =
  | "implement"
  | "review"
  | "explore"
  | "update-branch";

/** The repository (in its canonical case, as origin names it) and the issue or pull request number a run is about. */
export interface SummaryTarget {
  repo: string;
  number: number;
}

export interface RunSummary {
  schemaVersion: number;
  runId: string;
  coordinatorCommit: string;
  coordinatorDirty: boolean | null;
  /** `null` for a run with no issue or pull request (a task file with no source issue). */
  target: SummaryTarget | null;
  operation: SummaryOperation;
  outcome: unknown;
  phases: PhaseSummary[];
  /** `true` only on a review replay; a normal run's summary has no such field. */
  replay?: true;
  /** The `--head` a replay was given. */
  replayHead?: string;
}

/** What a phase attempt is, as the coordinator knows it before it reads any session. */
export interface PhaseFacts {
  kind: string;
  attempt: number;
  startedAt?: string;
  endedAt?: string;
  error?: unknown;
  result?: unknown;
  modelCommands?: ModelCommandsRecord[];
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

export interface SubmissionAttempt {
  session: string;
  /** What the model sent: a Claude `StructuredOutput` call's input, or a Codex session's final structured message
   * (parsed from its text; the text itself when it is not JSON). Never the runner's rebuilt result. */
  submitted: unknown;
  /** `accepted` or `rejected` (the tool result was an error); `unanswered` when the transcript has no outcome for the
   * call; `null` for Codex, whose sessions carry no acceptance signal. */
  status: "accepted" | "rejected" | "unanswered" | null;
  /** The rejection text the model was shown. */
  error?: string;
}

export type Submissions =
  | {
      available: true;
      attempts: SubmissionAttempt[];
      /** Present when transcript lines could not be parsed: the attempts may be incomplete. */
      unparsableLines?: number;
    }
  | {
      available: false;
      reason: "no-session" | "session-unavailable" | "session-unreadable";
    };

interface SessionRead {
  counts: Record<string, number>;
  attempts: Omit<SubmissionAttempt, "session">[];
  unparsableLines: number;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => asRecord(part).text ?? "").join("")
      : "";

// One pass over a session: Claude tool calls by tool name, each call once by its id (a resumed session repeats earlier
// records), and every submission attempt in order, or null when the session cannot be read.
async function readSession(
  path: string,
  provider: "claude" | "codex",
): Promise<SessionRead | null> {
  const seen = new Set<string>();
  const counts: Record<string, number> = {};
  const attempts: SessionRead["attempts"] = [];
  const claudeAttempts = new Map<string, SessionRead["attempts"][number]>();
  let lastMessage: unknown;
  let unparsableLines = 0;
  try {
    const lines = createInterface({
      input: createReadStream(path, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (line.trim() === "") continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        unparsableLines += 1;
        continue;
      }
      if (provider === "codex") {
        const { type, payload } = asRecord(record);
        const item = asRecord(asRecord(payload).item);
        if (
          type === "event_msg" &&
          asRecord(payload).type === "item_completed" &&
          item.type === "agent_message" &&
          typeof item.text === "string"
        )
          lastMessage = item.text;
        continue;
      }
      const content = asRecord(asRecord(record).message).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        const {
          type,
          id,
          name,
          input,
          tool_use_id,
          is_error,
          content: result,
        } = asRecord(block);
        if (type === "tool_result" && typeof tool_use_id === "string") {
          const attempt = claudeAttempts.get(tool_use_id);
          if (attempt?.status === "unanswered") {
            attempt.status = is_error === true ? "rejected" : "accepted";
            if (is_error === true) attempt.error = textOf(result);
          }
          continue;
        }
        if (type !== "tool_use" || typeof name !== "string") continue;
        if (typeof id === "string") {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        counts[name] = (counts[name] ?? 0) + 1;
        if (name === "StructuredOutput") {
          const attempt = {
            submitted: input,
            status: "unanswered" as const,
          };
          attempts.push(attempt);
          if (typeof id === "string") claudeAttempts.set(id, attempt);
        }
      }
    }
    if (typeof lastMessage === "string") {
      let submitted: unknown = lastMessage;
      try {
        submitted = JSON.parse(lastMessage);
      } catch {
        // Not JSON: the text is what the model sent.
      }
      attempts.push({ submitted, status: null });
    }
    return { counts, attempts, unparsableLines };
  } catch {
    return null;
  }
}

function statusOf(records: ModelCommandsRecord[]): SessionStatus {
  if (!records.length || records.some(({ unavailable }) => unavailable))
    return "unavailable";
  return records.some(({ partial }) => partial) ? "partial" : "ok";
}

const isPrReviewResult = (value: unknown): value is Record<string, unknown> =>
  asRecord(value).prReview === true;

async function phaseSummary(
  facts: PhaseFacts,
  diagnosticsDirectory: string,
): Promise<PhaseSummary> {
  const records = facts.modelCommands ?? [];
  const toolCalls: Record<string, number> = {};
  let unreadable = false;
  let counted = false;
  let submissionsUnreadable = false;
  const shown = (path: string) =>
    isAbsolute(path) ? relative(diagnosticsDirectory, path) : path;
  const attempts: SubmissionAttempt[] = [];
  let unparsableLines = 0;
  for (const { provider, sessionPath, unavailable } of records) {
    if (
      !sessionPath ||
      unavailable ||
      (provider !== "claude" && provider !== "codex")
    ) {
      submissionsUnreadable = true;
      continue;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: one session stream at a time.
    const read = await readSession(sessionPath, provider);
    if (!read) submissionsUnreadable = true;
    unparsableLines += read?.unparsableLines ?? 0;
    for (const attempt of read?.attempts ?? [])
      attempts.push({ session: shown(sessionPath), ...attempt });
    if (provider !== "claude") continue;
    counted = true;
    if (!read) unreadable = true;
    for (const [name, count] of Object.entries(read?.counts ?? {}))
      toolCalls[name] = (toolCalls[name] ?? 0) + count;
  }
  const withShownPath = (record: ModelCommandsRecord) => {
    const copy = { ...record };
    if (record.sessionPath) copy.sessionPath = shown(record.sessionPath);
    return copy;
  };
  const usages = records.map(({ usage }) => usage);
  const status = statusOf(records);
  return {
    kind: facts.kind,
    attempt: facts.attempt,
    startedAt: facts.startedAt ?? null,
    endedAt: facts.endedAt ?? null,
    incomplete:
      facts.endedAt === undefined ||
      facts.error !== undefined ||
      facts.result === undefined,
    sessions: records.flatMap(({ sessionPath }) =>
      sessionPath ? [shown(sessionPath)] : [],
    ),
    sessionStatus:
      (unreadable || unparsableLines > 0) && status === "ok"
        ? "partial"
        : status,
    toolCalls: counted ? toolCalls : null,
    toolCallsUnavailable: records.some(({ provider }) => provider === "codex")
      ? "codex"
      : counted
        ? null
        : records.length
          ? "session-unavailable"
          : "no-session",
    modelCommands: records.map(withShownPath),
    usage:
      usages.length && usages.every((usage) => usage !== undefined)
        ? sumUsage(usages as TokenUsage[])
        : null,
    ...(isPrReviewResult(facts.result) ? { builtReview: facts.result } : {}),
    submissions: !records.length
      ? { available: false, reason: "no-session" }
      : submissionsUnreadable
        ? {
            available: false,
            reason: records.some(({ unavailable }) => unavailable)
              ? "session-unavailable"
              : "session-unreadable",
          }
        : {
            available: true,
            attempts,
            ...(unparsableLines > 0 && { unparsableLines }),
          },
  };
}

/** The phase attempts a saved implementation run recorded. A resumed phase's later sessions are a `continuation`
 * attempt of their own: they share the attempt's boundaries and carry its result. */
export function implementPhaseFacts(state: unknown): PhaseFacts[] {
  const history = asRecord(state).history;
  if (!Array.isArray(history)) return [];
  return history.flatMap((raw) => {
    const entry = asRecord(raw);
    const kind = entry.phase;
    if (!["implementation", "review", "correction"].includes(kind as string))
      return [];
    const base = {
      attempt: typeof entry.attempt === "number" ? entry.attempt : 1,
      startedAt: typeof entry.at === "string" ? entry.at : undefined,
      endedAt:
        typeof entry.completedAt === "string" ? entry.completedAt : undefined,
      error: entry.error,
      // As the model submitted it, not the normalized result the saved state keeps under `result`.
      result: entry.submittedResult,
    };
    const all = Array.isArray(entry.modelCommands)
      ? (entry.modelCommands as ModelCommandsRecord[])
      : [];
    // The standards review's session (ADR 0020) counts in the phase's first attempt; it is not a resumed turn.
    const standards = all.filter((record) => record.standardsReview);
    const sessions = all.filter((record) => !record.standardsReview);
    const resumed = asRecord(entry.continuation).resumed === true;
    return resumed && sessions.length > 1
      ? [
          {
            ...base,
            kind: kind as string,
            modelCommands: [...standards, ...sessions.slice(0, 1)],
          },
          { ...base, kind: "continuation", modelCommands: sessions.slice(1) },
        ]
      : [
          {
            ...base,
            kind: kind as string,
            modelCommands: [...standards, ...sessions],
          },
        ];
  });
}

export async function buildRunSummary({
  runId,
  revision,
  target,
  operation,
  outcome,
  phases,
  diagnosticsDirectory,
  replay,
  replayHead,
}: {
  runId: string;
  revision: { coordinatorCommit: string; coordinatorDirty: boolean | null };
  target: SummaryTarget | null;
  operation: SummaryOperation;
  outcome: unknown;
  phases: PhaseFacts[];
  diagnosticsDirectory: string;
  replay?: true;
  replayHead?: string;
}): Promise<RunSummary> {
  return {
    schemaVersion: RUN_SUMMARY_SCHEMA_VERSION,
    runId,
    coordinatorCommit: revision.coordinatorCommit,
    coordinatorDirty: revision.coordinatorDirty,
    target,
    operation,
    outcome,
    phases: await Promise.all(
      phases.map((facts) => phaseSummary(facts, diagnosticsDirectory)),
    ),
    ...replayFacts(replay, replayHead),
  };
}

/** The run-end category of a saved state: `readRunOutcome`'s closed outcome, or null with no saved state. */
export const outcomeOf = (state: unknown) =>
  state === undefined ? null : readRunOutcome(state);

/**
 * What an Implement or Review run is about: a Review's pull request, else the source issue the run already resolved.
 * The saved target and source association are lower-cased, so the repository's canonical case comes from the checkout's
 * origin, which is the same repository whenever the lower-cased names agree.
 */
export function implementSummaryFacts(
  options: {
    reviewPullRequest?: number;
    repositoryPath?: string;
    replay?: boolean;
    replayHead?: string;
  },
  sourceIssue: { repo: string; issue: number } | undefined,
  checkoutSlug: (repositoryPath: string) => string | undefined,
): {
  operation: SummaryOperation;
  target: SummaryTarget | null;
  replay?: true;
  replayHead?: string;
} {
  const review = options.reviewPullRequest !== undefined;
  const slug = options.repositoryPath
    ? checkoutSlug(options.repositoryPath)
    : undefined;
  const repo = review ? slug : sourceIssue?.repo;
  const number = review ? options.reviewPullRequest : sourceIssue?.issue;
  const canonical =
    slug !== undefined && repo?.toLowerCase() === slug.toLowerCase()
      ? slug
      : repo;
  return {
    operation: review ? "review" : "implement",
    target:
      canonical !== undefined && number !== undefined
        ? { repo: canonical, number }
        : null,
    ...replayFacts(options.replay, options.replayHead),
  };
}
