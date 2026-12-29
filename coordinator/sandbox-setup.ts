import { ungrantedUvGitFetchHint } from "./uv-git-fetch-failure.ts";
import { errorMessageText } from "./error-output.ts";
import { shellQuote } from "./shell-quote.ts";

const OUTPUT_TAIL_LIMIT = 4000;

// What a failed setup command records; `setupFinding` builds the finding text from it.
export interface SetupFailure {
  command: string;
  exitCode: number | null;
  timedOut?: boolean;
  timeoutMs?: number;
  output: string;
  hint?: string;
  /** The commit the failure is attributed to, set by the browser review runner. */
  commit?: string;
}

const isSetupFailure = (value: unknown): value is SetupFailure =>
  typeof value === "object" &&
  value !== null &&
  "command" in value &&
  typeof value.command === "string" &&
  "output" in value &&
  typeof value.output === "string" &&
  "exitCode" in value &&
  (value.exitCode === null || typeof value.exitCode === "number") &&
  (!("hint" in value) ||
    value.hint === undefined ||
    typeof value.hint === "string") &&
  (!("commit" in value) ||
    value.commit === undefined ||
    typeof value.commit === "string");

// The failed setup command an error carries (see `setupError`), when it carries one. A `setupFailure` that does not
// have a command, an exit code and output is not a setup failure: the error is then treated as carrying none.
export function setupFailureOf(error: unknown): SetupFailure | undefined {
  if (typeof error !== "object" || error === null || !("setupFailure" in error))
    return undefined;
  return isSetupFailure(error.setupFailure) ? error.setupFailure : undefined;
}

// What a host that could not prepare the setup's inputs (the fetch, a grant, credentials) throws: the error itself,
// tagged. Setup has not run when it is thrown. An abort is never tagged.
export function tagHostPreparationFailure(error: unknown) {
  // A frozen or non-extensible error cannot take the tag, and is not changed: its wrapper carries it instead.
  const tagged =
    error instanceof Error && Object.isExtensible(error)
      ? error
      : new Error(errorMessageText(error), { cause: error });
  return Object.assign(tagged, { hostPreparationFailure: true as const });
}

export function hostPreparationFailureOf(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { hostPreparationFailure?: unknown }).hostPreparationFailure ===
      true
  );
}

// One setup diagnostic: `started`, then `finished` with the outcome.
export interface SetupDiagnostic {
  event: string;
  scope: string;
  attempt: number;
  commandIndex: number;
  command: string;
  workingDirectory: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  failureReason?: string;
  stdout?: string;
  stderr?: string;
  stderrAvailable?: boolean;
}

// The part of a Sandcastle sandbox a setup command runs in.
interface SetupSandbox {
  exec(
    command: string,
    options: { onLine: (line: string) => void },
  ): Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
}

// A setup command that did not succeed. `setupFailure` is what callers read to attribute the failure: the engine
// ends a run whose setup fails in the model sandbox, and the runner turns one in a checks or baseline sandbox into
// a `setup` finding. `output` is the stdout/stderr tail, or for a timeout the stdout lines printed before it
// (Sandcastle's `exec` reports only stdout lines through `onLine`; stderr is lost, and so is everything when the
// command printed nothing).
function setupFailed({
  scope,
  command,
  exitCode,
  timedOut = false,
  timeoutMs,
  output,
  hint,
}: SetupFailure & { scope: string }) {
  const error: Error & { setupFailure?: SetupFailure } = new Error(
    timedOut
      ? `Setup command timed out in the ${scope} sandbox after ${timeoutMs}ms: ${command}`
      : `Setup command failed in the ${scope} sandbox (exit code ${exitCode}): ${command}`,
  );
  error.setupFailure = {
    command,
    exitCode,
    timedOut,
    ...(timedOut ? { timeoutMs } : {}),
    ...(hint ? { hint } : {}),
    output: hint ? "" : output.slice(-OUTPUT_TAIL_LIMIT),
  };
  return error;
}

// The one place the finding text for a failed setup is built. Named `setup` (checks are `check-NN`), with the
// failing command and its outcome, followed by a safe hint or the output when requested.
export function setupFinding(
  { command, exitCode, timedOut, timeoutMs, output, hint }: SetupFailure,
  { withOutput = true }: { withOutput?: boolean } = {},
) {
  const headline = timedOut
    ? `setup timed out${timeoutMs === undefined ? "" : ` after ${timeoutMs}ms`}: ${command}`
    : `setup exited with code ${exitCode}: ${command}`;
  if (hint) return `${headline}\n${hint}`;
  if (!withOutput) return headline;
  if (output) return `${headline}\n${output}`;
  return timedOut ? `${headline}\n(no output was captured)` : headline;
}

// Runs one setup command to success, failing on a non-zero exit, on the time limit, or when the run aborts.
export async function runSetupCommand(
  sandbox: SetupSandbox,
  command: string,
  {
    scope,
    attempt,
    commandIndex,
    workingDirectory,
    gitConfig,
    preparedGitOrigins = [],
    setupTimeoutMs,
    signal,
    recordSetup,
  }: {
    scope: string;
    attempt: number;
    commandIndex: number;
    workingDirectory: string;
    gitConfig?: string;
    preparedGitOrigins?: string[];
    setupTimeoutMs: number;
    signal?: AbortSignal;
    recordSetup?: (record: SetupDiagnostic) => unknown;
  },
) {
  let timer: NodeJS.Timeout | undefined;
  // The promise executor below assigns it before anything reads it.
  let onAbort!: () => void;
  let partial = "";
  let captured:
    | { exitCode: number; stdout: string; stderr: string }
    | undefined;
  let timedOut = false;
  let failureReason: string | undefined;
  let diagnosticErrorReported = false;
  const startedAt = new Date().toISOString();
  const startedClock = performance.now();
  const common = {
    scope,
    attempt,
    commandIndex,
    command,
    workingDirectory,
    startedAt,
  };
  const recordDiagnostic = async (record: SetupDiagnostic) => {
    try {
      await recordSetup?.(record);
    } catch (error) {
      if (!diagnosticErrorReported) {
        diagnosticErrorReported = true;
        console.error(
          `Could not record setup diagnostics: ${errorMessageText(error)}`,
        );
      }
    }
  };
  await recordDiagnostic({ event: "started", ...common });
  const stop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(
        setupFailed({
          scope,
          command,
          exitCode: null,
          timedOut: true,
          timeoutMs: setupTimeoutMs,
          output: partial,
        }),
      );
    }, setupTimeoutMs);
    onAbort = () => reject(signal!.reason ?? new Error("Run aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  try {
    const setupCommand = gitConfig
      ? `(export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=${shellQuote(gitConfig)};\n${command}\n)`
      : command;
    const running = sandbox.exec(setupCommand, {
      onLine: (line: string) => {
        partial = `${partial}${partial ? "\n" : ""}${line}`.slice(
          -OUTPUT_TAIL_LIMIT,
        );
      },
    });
    // Closing the sandbox after a timeout may reject the abandoned exec; that is not a second failure.
    running.catch(() => {});
    const result = await Promise.race([running, stop]);
    captured = {
      exitCode: result.exitCode,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
    if (result.exitCode !== 0)
      throw setupFailed({
        scope,
        command,
        exitCode: result.exitCode,
        hint: ungrantedUvGitFetchHint(captured.stderr, preparedGitOrigins),
        output: [result.stdout, result.stderr]
          .map((text) => (text ?? "").trim())
          .filter(Boolean)
          .join("\n"),
      });
  } catch (error) {
    failureReason = errorMessageText(error);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    await recordDiagnostic({
      event: "finished",
      ...common,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedClock),
      exitCode: captured?.exitCode ?? null,
      timedOut,
      ...(failureReason ? { failureReason } : {}),
      stdout: captured?.stdout ?? partial,
      stderr: captured?.stderr ?? "",
      stderrAvailable: captured !== undefined,
    });
  }
}
