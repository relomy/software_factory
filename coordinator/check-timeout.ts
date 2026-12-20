// The per-check timeout as the run record shows it. A timeout ends the run `failed` (ADR 0009: a thrown error, not a
// failed check), so the report and the terminal JSON name the check from the structured diagnostic, never from text.
/** The diagnostic written for a check that hit the per-check limit; the run record and both ended-run outputs read it. */
export interface CheckTimeoutDiagnostic {
  result: "error";
  // The head the attempt checked; absent when neither the attempt nor the task names one.
  head?: string;
  attempt: number;
  check: string;
  reason: string;
  timedOut: true;
  limitMs: number;
  command: string;
  skippedChecks: string[];
  partialOutput: {
    stdout: string;
    stderr: string;
    stdoutTruncated: boolean;
  };
}

/** The limit as a person reads it: "5-minute", "30-second" or "5 ms". */
export function describeLimit(limitMs: number) {
  if (limitMs >= 60_000)
    return `${Number((limitMs / 60_000).toFixed(2))}-minute`;
  if (limitMs >= 1000) return `${Number((limitMs / 1000).toFixed(2))}-second`;
  return `${limitMs} ms`;
}

/** The check that hit the per-check limit, with the sentence both outputs show. */
export interface CheckTimeout {
  check: string;
  message: string;
}

/** Whether a recorded check diagnostic is the one written for a check that hit its limit. */
export function isCheckTimeout(
  diagnostic: unknown,
): diagnostic is CheckTimeoutDiagnostic {
  if (typeof diagnostic !== "object" || diagnostic === null) return false;
  const { timedOut, check, limitMs, command, skippedChecks } =
    diagnostic as Record<string, unknown>;
  return (
    timedOut === true &&
    typeof check === "string" &&
    typeof limitMs === "number" &&
    typeof command === "string" &&
    Array.isArray(skippedChecks)
  );
}

function listNames(names: string[]) {
  if (names.length < 3) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

interface CheckAttempts {
  status?: string;
  failedPhase?: string;
  checkAttempts?: { result?: string; diagnostic?: unknown }[];
}

/** The coordinator's timeout diagnostic for the last attempt, if that attempt timed out. */
export function lastCheckTimeout(state: CheckAttempts) {
  const attempt = state.checkAttempts?.at(-1);
  return attempt?.result === "error" && isCheckTimeout(attempt.diagnostic)
    ? attempt.diagnostic
    : null;
}

/** The check that hit the per-check limit in the last check attempt, or null when the last attempt had no timeout or the
 * timeout did not end the run: the run did not end failed, or it failed in a later step (a pull request review's fix
 * commits whose check timed out are discarded, and the review is still posted). */
export function describeCheckTimeout(
  state: CheckAttempts,
): CheckTimeout | null {
  if (state.status !== undefined && state.status !== "failed") return null;
  if (state.failedPhase !== undefined && state.failedPhase !== "checks")
    return null;
  const diagnostic = lastCheckTimeout(state);
  if (!diagnostic) return null;
  const { check, limitMs, command, skippedChecks } = diagnostic;
  const skipped =
    skippedChecks.length > 0
      ? `${listNames(skippedChecks)} ${skippedChecks.length === 1 ? "was" : "were"} skipped and `
      : "";
  return {
    check,
    message: `${check} (\`${command}\`) hit the ${describeLimit(limitMs)} limit; ${skipped}the run ended failed.`,
  };
}
