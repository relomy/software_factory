import { closeExecution } from "./execution-cleanup.mjs";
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
    output: output.slice(-OUTPUT_TAIL_LIMIT),
  };
  return error;
}

// The one place the finding text for a failed setup is built. Named `setup` (checks are `check-NN`), with the
// failing command, then what it printed unless `withOutput` is false (a timeout keeps only the stdout lines seen
// before it, so an empty capture is said so rather than shown as an empty output).
export function setupFinding(
  { command, exitCode, timedOut, timeoutMs, output },
  { withOutput = true } = {}
) {
  const headline = timedOut
    ? `setup timed out${timeoutMs === undefined ? "" : ` after ${timeoutMs}ms`}: ${command}`
    : `setup exited with code ${exitCode}: ${command}`;
  if (!withOutput) return headline;
  if (output) return `${headline}\n${output}`;
  return timedOut ? `${headline}\n(no output was captured)` : headline;
}

// Runs one setup command to success, failing on a non-zero exit, on the time limit, or when the run aborts.
async function runSetupCommand(
  sandbox,
  command,
  {
    scope,
    attempt,
    commandIndex,
    workingDirectory,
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
    const running = sandbox.exec(command, {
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

// One task worktree, with Sandcastle sandboxes on it: `model` for every model phase and git/status read, and a
// checks sandbox per checks attempt (`withChecks`) for deterministic check commands. They differ only in the
// options `optionsFor(scope)` returns, which is how the host /tmp mount reaches checks and never the model.
// Callers see sandboxes, not worktree plumbing.
//
// `prepareWorktree(worktreePath)`, when given, runs once on the host right after the task worktree exists. A throw
// fails the open with the worktree closed.
//
// `setupCommands` (the repo's `.factory.json` setup) run in order in every sandbox, right after it opens and
// before it is handed out: once in the model sandbox, and again in each checks sandbox (opened fresh per attempt,
// so setup sees the current head) and each baseline sandbox. A non-zero exit, `setupTimeoutMs` (required when
// there are commands), or an aborted `signal` fails the open with that sandbox closed and nothing cached. They
// run through `exec`, not Sandcastle's `createSandbox` hooks: probed on Seatbelt, 0.14.0 hooks ignore a non-zero
// exit and `timeoutMs` and run entries in parallel. The model and checks sandboxes share the task worktree, so
// setup's files are visible across them; the baseline sandbox has its own worktree and gets its own setup.
export async function openTaskSandboxes({
  createWorktree,
  worktree: { cwd, branch, baseBranch },
  sandboxProvider,
  optionsFor,
  discardWorktree,
  setupCommands = [],
  setupTimeoutMs,
  recordSetup,
  prepareWorktree,
  signal,
  preserveWorktree = false,
  preserveBaselineWorktree = false,
  onCleanupFailure,
  recordTaskWorkspace,
}) {
  if (
    setupCommands.length > 0 &&
    !(Number.isFinite(setupTimeoutMs) && setupTimeoutMs > 0)
  )
    throw new Error(
      "Setup commands require a positive setupTimeoutMs time limit"
    );
  const worktree = await createWorktree({
    cwd,
    branchStrategy: { type: "branch", branch, baseBranch },
  });
  // Host-side work on the new task worktree, before any sandbox opens or setup runs in it (for example the hooks
  // the sandbox's commits need). Not run for a baseline worktree, which no model commits in.
  try {
    await recordTaskWorkspace?.(worktree.worktreePath);
    await prepareWorktree?.(worktree.worktreePath);
  } catch (error) {
    if (!preserveWorktree) await worktree.close();
    throw error;
  }
  let setupAttempt = 0;
  let cleanupFailure;
  const closeSandbox = async (sandbox) => {
    try {
      await closeExecution(sandbox);
    } catch (error) {
      cleanupFailure ??= error;
      onCleanupFailure?.(error);
      throw error;
    }
  };
  // A sandbox on `on` with the setup already run in it; a setup failure closes it before rethrowing.
  const open = async (scope, on = worktree) => {
    const sandbox = await on.createSandbox({
      sandbox: sandboxProvider(optionsFor(scope)),
    });
    const attempt = ++setupAttempt;
    try {
      for (const [index, command] of setupCommands.entries())
        // oxlint-disable-next-line eslint/no-await-in-loop -- Setup commands depend on the preceding command completing.
        await runSetupCommand(sandbox, command, {
          scope,
          attempt,
          commandIndex: index + 1,
          workingDirectory: on.worktreePath ?? cwd,
          setupTimeoutMs,
          signal,
          recordSetup,
        });
    } catch (error) {
      await closeSandbox(sandbox);
      throw error;
    }
    return sandbox;
  };

  let model;
  try {
    model = await open("model");
  } catch (error) {
    // Nothing is left open: the sandbox is already closed, so only the worktree remains.
    if (!preserveWorktree && !cleanupFailure) await worktree.close();
    throw error;
  }

  let activeChecks;
  return {
    model,
    // A fresh checks sandbox (setup run in it) for one checks attempt, closed when `use` settles. Nothing is
    // cached: a failed open leaves nothing behind, and the next attempt sets up again against the current head.
    // Opened only for checks, so model phases never get a /tmp-capable sandbox.
    async withChecks(use) {
      const sandbox = await open("checks");
      activeChecks = sandbox;
      try {
        return await use(sandbox);
      } finally {
        // `close()` may already have closed it (a timed-out check closes the run's sandboxes).
        if (activeChecks === sandbox) {
          await closeSandbox(sandbox);
          activeChecks = undefined;
        }
      }
    },
    // A throwaway checks sandbox on its own worktree at `commit` (a branch `<branch>-baseline` created at that
    // commit), for re-running checks against a baseline. The task worktree is never moved, so the model's
    // commits and files are untouched. `aroundChecks` covers setup, use and sandbox close, after host ref
    // creation and before host disposal. Retained baseline refs remain protected during sandbox execution.
    // Unless preservation is requested, `discardWorktree` removes the worktree and branch after use.
    async withBaselineChecks(commit, use, aroundChecks = (work) => work()) {
      const baselineBranch = `${branch}-baseline`;
      const baseline = await createWorktree({
        cwd,
        branchStrategy: {
          type: "branch",
          branch: baselineBranch,
          baseBranch: commit,
        },
      });
      try {
        return await aroundChecks(async () => {
          const sandbox = await open("checks", baseline);
          try {
            return await use(sandbox);
          } finally {
            await closeSandbox(sandbox);
          }
        });
      } finally {
        if (!cleanupFailure && !preserveBaselineWorktree) {
          try {
            await baseline.close();
          } finally {
            await discardWorktree?.({
              worktreePath: baseline.worktreePath,
              branch: baselineBranch,
            });
          }
        }
      }
    },
    // `discard` also removes the task worktree and branch that Sandcastle keeps when the worktree is dirty, for a
    // run that will not use them again.
    async close({ discard = false } = {}) {
      const failures = [];
      const attempt = async (close) => {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      };
      const checks = activeChecks;
      await Promise.all([
        ...(checks ? [attempt(() => closeSandbox(checks))] : []),
        attempt(() => closeSandbox(model)),
      ]);
      if (cleanupFailure) throw cleanupFailure;
      activeChecks = undefined;
      if (!preserveWorktree) await attempt(() => worktree.close());
      if (discard && !preserveWorktree && failures.length === 0)
        await attempt(async () =>
          discardWorktree?.({ worktreePath: worktree.worktreePath, branch })
        );
      if (failures.length > 0) throw failures[0];
    },
  };
}
