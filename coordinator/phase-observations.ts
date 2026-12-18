import { readCodexActions } from "./codex-actions.ts";

type Observe = (observation: Record<string, unknown>) => unknown;

interface SetupRecord {
  event?: string;
  commandIndex?: number;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
}

interface TurnResult {
  iterations?: { sessionId?: string }[];
}

const now = () => new Date().toISOString();

export async function observeOperation<T>(
  observe: Observe | undefined | null,
  facts: Record<string, unknown>,
  work: () => Promise<T> | T,
  outcome: (result: T) => string,
) {
  if (!observe) return work();
  const start = now();
  let result: T;
  let status = "failed";
  try {
    result = await work();
    status = outcome(result);
    return result;
  } finally {
    observe({ ...facts, start, end: now(), outcome: status });
  }
}

export function observeSetup(
  observe: Observe | undefined | null,
  scope: string,
  record: SetupRecord,
) {
  if (record.event !== "finished") return;
  observe?.({
    kind: "setup",
    scope,
    sequence: record.commandIndex,
    start: record.startedAt,
    end: record.finishedAt,
    outcome: record.exitCode === 0 ? "completed" : "failed",
    exitCode: record.exitCode,
  });
}

export async function observeCodexTurn<T>(
  observe: Observe | undefined | null,
  sequence: number,
  work: () => Promise<T>,
  findSession: (sessionId: string) => Promise<{ path?: string } | undefined>,
) {
  if (!observe) return work();
  const start = now();
  let actions: Awaited<ReturnType<typeof readCodexActions>> | undefined;
  let result: T | undefined;
  let end: string | undefined;
  try {
    result = await work();
    end = now();
    try {
      const sessions = new Set(
        (result as TurnResult).iterations
          ?.map(({ sessionId }: { sessionId?: string }) => sessionId)
          .filter(Boolean),
      );
      if (sessions.size === 1) {
        const session = await findSession(
          sessions.values().next().value as string,
        );
        if (session?.path)
          actions = await readCodexActions(session.path, { start, end });
      }
    } catch {
      // Local native evidence may be missing even when the invocation returned.
    }
    return result;
  } finally {
    observe({
      kind: "turn",
      sequence,
      start,
      end: end ?? now(),
      outcome: result ? "completed" : "failed",
      coverage: actions
        ? actions.partial
          ? "partial"
          : "available"
        : "unknown",
    });
    for (const action of actions?.actions ?? [])
      observe({ kind: "action", turn: sequence, ...action });
  }
}
