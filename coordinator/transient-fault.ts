// What counts as a transient fault: a cause the same input is expected to get past on a second try (ADR 0009, the
// amendment of 2026-12-06; #858). The list is closed. A cause is matched by a code at its origin, never by reading an
// error's message: a Node network error code, or a `TransientFaultError` an origin throws for a cause it classified
// (the provider's own limit and outage detection, #304). Every other error is deterministic and is not retried.

/** The closed list of transient causes, defined in GLOSSARY.md under "Automatic retry". */
export const TRANSIENT_CAUSES = [
  "provider-rate-limit",
  "provider-outage",
  "network",
  "runner",
] as const;

export type TransientCause = (typeof TRANSIENT_CAUSES)[number];

/** Whether a saved or thrown value is one of the closed causes. */
export function isTransientCause(value: unknown): value is TransientCause {
  return (
    typeof value === "string" &&
    (TRANSIENT_CAUSES as readonly string[]).includes(value)
  );
}

/** One automatic retry, as the run state saves it: the phase and the attempt that failed, the cause, and when. */
export interface AutomaticRetry {
  phase: string;
  attempt: number;
  cause: TransientCause;
  at: string;
}

/** An error an origin throws once it has classified its failure as a transient cause. */
export class TransientFaultError extends Error {
  readonly transientCause: TransientCause;
  constructor(
    transientCause: TransientCause,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TransientFaultError";
    this.transientCause = transientCause;
  }
}

// The Node error codes of a connection that failed or was cut, which a second try is expected to get past.
const NETWORK_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/** The transient cause of a thrown value, or undefined when it is deterministic. Reads the error and its `cause`. */
export function transientCauseOf(error: unknown): TransientCause | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error instanceof TransientFaultError) return error.transientCause;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && NETWORK_CODES.has(code)) return "network";
  return transientCauseOf(error.cause);
}
