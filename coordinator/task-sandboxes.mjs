// One task worktree, two Sandcastle sandboxes on it: `model` for every model phase and git/status read, and
// `checks()` for deterministic check commands. They differ only in the options `optionsFor(scope)` returns, which
// is how the host /tmp mount reaches checks and never the model. Callers see sandboxes, not worktree plumbing.
export async function openTaskSandboxes({
  createWorktree,
  worktree: { cwd, branch, baseBranch },
  sandboxProvider,
  optionsFor,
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
  } catch (error) {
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
