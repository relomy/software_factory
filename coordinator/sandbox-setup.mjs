import { ungrantedUvGitFetchHint } from "./uv-git-fetch-failure.ts";

const OUTPUT_TAIL_LIMIT = 4000;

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
}) {
  const error = new Error(
    timedOut
      ? `Setup command timed out in the ${scope} sandbox after ${timeoutMs}ms: ${command}`
      : `Setup command failed in the ${scope} sandbox (exit code ${exitCode}): ${command}`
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
  { command, exitCode, timedOut, timeoutMs, output, hint },
  { withOutput = true } = {}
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
  sandbox,
  command,
  {
    scope,
    attempt,
    commandIndex,
    workingDirectory,
    gitConfig,
    preparedGitOrigins = /** @type {string[]} */ ([]),
    setupTimeoutMs,
    signal,
    recordSetup,
  }
) {
  let timer;
  let onAbort;
  let partial = "";
  let captured;
  let timedOut = false;
  let failureReason;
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
  const recordDiagnostic = async (record) => {
    try {
      await recordSetup?.(record);
    } catch (error) {
      if (!diagnosticErrorReported) {
        diagnosticErrorReported = true;
        console.error(
          `Could not record setup diagnostics: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  };
  await recordDiagnostic({ event: "started", ...common });
  const stop = new Promise((_, reject) => {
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
        })
      );
    }, setupTimeoutMs);
    onAbort = () => reject(signal.reason ?? new Error("Run aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  try {
    const setupCommand = gitConfig
      ? `(export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL='${gitConfig.replaceAll("'", "'\\''")}';\n${command}\n)`
      : command;
    const running = sandbox.exec(setupCommand, {
      onLine: (line) => {
        partial = `${partial}${partial ? "\n" : ""}${line}`.slice(
          -OUTPUT_TAIL_LIMIT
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
    failureReason = error instanceof Error ? error.message : String(error);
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
