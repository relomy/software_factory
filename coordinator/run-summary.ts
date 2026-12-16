// The per-run machine-readable summary (#1094): one file per run id in the run's diagnostics folder, joining what an
// investigation otherwise rebuilds by hand: each phase attempt's session files, boundaries, tool-call counts, model
// commands, token usage and submitted result. Built from the saved run state and the sessions it names; best effort.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { isAbsolute, relative } from "node:path";
import type { ModelCommandsRecord } from "./model-commands.ts";
import { sumUsage, type TokenUsage } from "./model-usage.ts";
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
  result: unknown;
}

export interface RunSummary {
  runId: string;
  coordinatorCommit: string;
  coordinatorDirty: boolean | null;
  outcome: unknown;
  phases: PhaseSummary[];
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

// Claude tool calls by tool name, each call once by its id (a resumed session repeats earlier records), or null when
// the session cannot be read.
async function countToolCalls(
  path: string,
): Promise<Record<string, number> | null> {
  const seen = new Set<string>();
  const counts: Record<string, number> = {};
  try {
    const lines = createInterface({
      input: createReadStream(path, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const content = asRecord(asRecord(record).message).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        const { type, id, name } = asRecord(block);
        if (type !== "tool_use" || typeof name !== "string") continue;
        if (typeof id === "string") {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        counts[name] = (counts[name] ?? 0) + 1;
      }
    }
    return counts;
  } catch {
    return null;
  }
}

function statusOf(records: ModelCommandsRecord[]): SessionStatus {
  if (!records.length || records.some(({ unavailable }) => unavailable))
    return "unavailable";
  return records.some(({ partial }) => partial) ? "partial" : "ok";
}

async function phaseSummary(
  facts: PhaseFacts,
  diagnosticsDirectory: string,
): Promise<PhaseSummary> {
  const records = facts.modelCommands ?? [];
  const toolCalls: Record<string, number> = {};
  let unreadable = false;
  let counted = false;
  for (const { provider, sessionPath, unavailable } of records) {
    if (provider !== "claude" || !sessionPath || unavailable) continue;
    counted = true;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: one session stream at a time.
    const counts = await countToolCalls(sessionPath);
    if (!counts) unreadable = true;
    for (const [name, count] of Object.entries(counts ?? {}))
      toolCalls[name] = (toolCalls[name] ?? 0) + count;
  }
  const shown = (path: string) =>
    isAbsolute(path) ? relative(diagnosticsDirectory, path) : path;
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
    sessionStatus: unreadable && status === "ok" ? "partial" : status,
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
    result: facts.result ?? null,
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
    const sessions = Array.isArray(entry.modelCommands)
      ? (entry.modelCommands as ModelCommandsRecord[])
      : [];
    const resumed = asRecord(entry.continuation).resumed === true;
    return resumed && sessions.length > 1
      ? [
          {
            ...base,
            kind: kind as string,
            modelCommands: sessions.slice(0, 1),
          },
          { ...base, kind: "continuation", modelCommands: sessions.slice(1) },
        ]
      : [{ ...base, kind: kind as string, modelCommands: sessions }];
  });
}

export async function buildRunSummary({
  runId,
  revision,
  outcome,
  phases,
  diagnosticsDirectory,
}: {
  runId: string;
  revision: { coordinatorCommit: string; coordinatorDirty: boolean | null };
  outcome: unknown;
  phases: PhaseFacts[];
  diagnosticsDirectory: string;
}): Promise<RunSummary> {
  return {
    runId,
    coordinatorCommit: revision.coordinatorCommit,
    coordinatorDirty: revision.coordinatorDirty,
    outcome,
    phases: await Promise.all(
      phases.map((facts) => phaseSummary(facts, diagnosticsDirectory)),
    ),
  };
}

/** The run-end category of a saved state: `readRunOutcome`'s closed outcome, or null with no saved state. */
export const outcomeOf = (state: unknown) =>
  state === undefined ? null : readRunOutcome(state);
