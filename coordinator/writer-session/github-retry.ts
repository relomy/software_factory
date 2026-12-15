// A bounded retry of a GitHub 5xx on an idempotent unattended `gh` call (#972): a read, a PUT or DELETE, or an activity
// label add (adding a label that is already there leaves one label). Any other POST, a comment post among them, and
// any PATCH are never retried: a second one can duplicate or reorder a write. Every other status is not retried
// either. The retries happen inside one call, before the session decides whether to stop. Private to
// `coordinator/writer-session.ts`.
import { setTimeout as pause } from "node:timers/promises";

/** Waits `ms` before the next attempt; injected so tests do not sleep. */
export type Wait = (ms: number, signal?: AbortSignal) => Promise<unknown>;

// The pause before each retry: two retries, so at most three attempts and four seconds of waiting per call.
const RETRY_DELAYS_MS = [1_000, 3_000];

// The `gh api` flags that add a request body, which makes gh default to POST.
const BODY_FLAGS = /^(?:--(?:input|field|raw-field)(?:=.*)?|-[fF]|-[fF].+)$/u;

const IDEMPOTENT_METHODS = ["GET", "HEAD", "PUT", "DELETE"];

// The `gh` subcommands that only read.
const READ_COMMANDS = ["issue view", "pr view", "pr list"];

// The method of a `gh api` call: the explicit `--method`, else POST when a body flag is given, else GET (gh's rule).
function apiMethod(commandArgs: string[]) {
  let body = false;
  for (let index = 1; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index]!;
    if (arg === "--method" || arg === "-X")
      return (commandArgs[index + 1] ?? "").toUpperCase();
    if (arg.startsWith("--method=")) return arg.slice(9).toUpperCase();
    if (BODY_FLAGS.test(arg)) body = true;
  }
  return body ? "POST" : "GET";
}

/** Whether repeating the call cannot change its effect. `operation` is the call site's safe operation label. */
export function isIdempotentCall(
  commandArgs: string[],
  operation: string,
  forwardedRequest = false,
) {
  if (commandArgs[0] !== "api")
    return READ_COMMANDS.includes(`${commandArgs[0]} ${commandArgs[1]}`);
  if (commandArgs[1] === "graphql") return false;
  const method = apiMethod(commandArgs);
  // The receiver checked the label event before consuming it. A replay could delete a newly applied request.
  if (forwardedRequest && method === "DELETE") return false;
  return (
    IDEMPOTENT_METHODS.includes(method) ||
    (method === "POST" && operation === "activity label add")
  );
}

function isServerError(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 500 && status <= 599;
}

/**
 * Runs `call`, and repeats an idempotent one that failed with a GitHub 5xx after each delay, unless `signal` aborted.
 * Rejects with the last failure.
 */
export async function retryServerErrors<T>(
  call: () => Promise<T>,
  {
    idempotent,
    signal,
    wait = (ms, waitSignal) => pause(ms, undefined, { signal: waitSignal }),
  }: { idempotent: boolean; signal?: AbortSignal; wait?: Wait | undefined },
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each retry waits for the attempt before it.
      return await call();
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (
        !idempotent ||
        delay === undefined ||
        signal?.aborted ||
        !isServerError(error)
      )
        throw error;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- The pause before the next attempt.
        await wait(delay, signal);
      } catch {
        throw error;
      }
    }
  }
}
