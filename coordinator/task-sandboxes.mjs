const OUTPUT_TAIL_LIMIT = 4000;

// A setup command that did not succeed. `setupFailure` is what the engine reads to end the run (the setup runs
// on the starting commit, so a failure is the starting commit's, not the model's).
function setupFailed({ command, exitCode, timedOut = false, result }) {
  const output = [result?.stdout, result?.stderr]
    .map((text) => (text ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .slice(-OUTPUT_TAIL_LIMIT);
  const error = new Error(
    `Setup command failed in the model sandbox (exit code ${exitCode}): ${command}`
  );
  error.setupFailure = { command, exitCode, timedOut, output };
  return error;
}

// Runs one setup command to success, failing on a non-zero exit, on the time limit, or when the run aborts.
async function runSetupCommand(sandbox, command, { setupTimeoutMs, signal }) {
  let timer;
  let onAbort;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(
            new Error(
              `Setup command timed out in the model sandbox after ${setupTimeoutMs}ms: ${command}`
            ),
            {
              setupFailure: {
                command,
                exitCode: null,
                timedOut: true,
                output: "",
              },
            }
          )
        ),
      setupTimeoutMs
    );
    onAbort = () => reject(signal.reason ?? new Error("Run aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  try {
    const running = sandbox.exec(command);
    // Closing the sandbox after a timeout may reject the abandoned exec; that is not a second failure.
    running.catch(() => {});
    const result = await Promise.race([running, stop]);
    if (result.exitCode !== 0)
      throw setupFailed({ command, exitCode: result.exitCode, result });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// One task worktree, two Sandcastle sandboxes on it: `model` for every model phase and git/status read, and
// `checks()` for deterministic check commands. They differ only in the options `optionsFor(scope)` returns, which
// is how the host /tmp mount reaches checks and never the model. Callers see sandboxes, not worktree plumbing.
//
// `setupCommands` (the repo's `.factory.json` setup) run once in the model sandbox, in order, before it is handed
// out; a non-zero exit, `setupTimeoutMs`, or an aborted `signal` fails the open with nothing left open. They run
// through `exec`, not Sandcastle's `createSandbox` hooks: probed on Seatbelt, 0.14.0 hooks ignore a non-zero exit
// and `timeoutMs` and run entries in parallel. The checks and baseline sandboxes run no setup (#52).
export async function openTaskSandboxes({
  createWorktree,
  worktree: { cwd, branch, baseBranch },
  sandboxProvider,
  optionsFor,
  discardWorktree,
  setupCommands = [],
  setupTimeoutMs,
  signal,
}) {
  const worktree = await createWorktree({
    cwd,
    branchStrategy: { type: "branch", branch, baseBranch },
  });
  const open = (scope) =>
    worktree.createSandbox({ sandbox: sandboxProvider(optionsFor(scope)) });

  let model;
  try {
    model = await open("model");
    for (const command of setupCommands)
      await runSetupCommand(model, command, { setupTimeoutMs, signal });
  } catch (error) {
    // Nothing is left open: the sandbox first (when it started), then the worktree.
    await model?.close().catch(() => {});
    await worktree.close();
    throw error;
  }

  let checks;
  return {
    model,
    // Opened on first use, so a run that never checks (read-only readiness) never gets a /tmp-capable sandbox.
    checks() {
      checks ??= open("checks");
      return checks;
    },
    // A throwaway checks sandbox on its own worktree at `commit` (a branch `<branch>-baseline` created at that
    // commit), for re-running checks against a baseline. The task worktree is never moved, so the model's
    // commits and files are untouched. The sandbox, worktree and branch are removed when `use` settles;
    // `discardWorktree` removes what Sandcastle preserves (a dirty worktree, the branch).
    async withBaselineChecks(commit, use) {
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
        const sandbox = await baseline.createSandbox({
          sandbox: sandboxProvider(optionsFor("checks")),
        });
        try {
          return await use(sandbox);
        } finally {
          await sandbox.close();
        }
      } finally {
        try {
          await baseline.close();
        } finally {
          await discardWorktree?.({
            worktreePath: baseline.worktreePath,
            branch: baselineBranch,
          });
        }
      }
    },
    async close() {
      const failures = [];
      const attempt = async (close) => {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      };
      if (checks) await attempt(async () => (await checks).close());
      await attempt(() => model.close());
      await attempt(() => worktree.close());
      if (failures.length > 0) throw failures[0];
    },
  };
}
