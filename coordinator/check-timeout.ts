// The per-check timeout as the run record shows it. A timeout ends the run `failed` (ADR 0009: a thrown error, not a
// failed check), so the report and the terminal JSON name the check from the structured diagnostic, never from text.

interface TimeoutState {
  checkAttempts?: { result?: string; diagnostic?: unknown }[];
}

/** The check that hit the per-check limit in the last check attempt, with the sentence both outputs show. */
export function describeCheckTimeout(
  state: TimeoutState
): { check: string; message: string } | null {
  const attempt = state.checkAttempts?.at(-1);
  if (attempt?.result !== "error") return null;
  const diagnostic = attempt.diagnostic as
    { timedOut?: unknown; check?: unknown } | undefined;
  if (diagnostic?.timedOut !== true || typeof diagnostic.check !== "string")
    return null;
  return {
    check: diagnostic.check,
    message: `${diagnostic.check} hit the 5-minute limit; later checks were skipped and the run ended failed.`,
  };
}
