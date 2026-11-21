import { readCodexActions } from "./codex-actions.mjs";

const now = () => new Date().toISOString();

export async function observeOperation(observe, facts, work, outcome) {
  if (!observe) return work();
  const start = now();
  let result;
  let status = "failed";
  try {
    result = await work();
    status = outcome(result);
    return result;
  } finally {
    observe({ ...facts, start, end: now(), outcome: status });
  }
}

export function observeSetup(observe, scope, record) {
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

export async function observeCodexTurn(observe, sequence, work, findSession) {
  if (!observe) return work();
  const start = now();
  let actions;
  let result;
  let end;
  try {
    result = await work();
    end = now();
    try {
      const sessions = new Set(
        result.iterations?.map(({ sessionId }) => sessionId).filter(Boolean)
      );
      if (sessions.size === 1) {
        const session = await findSession(sessions.values().next().value);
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
