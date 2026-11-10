// One task worktree, two Sandcastle sandboxes on it: `model` for every model phase and git/status read, and
// `checks()` for deterministic check commands. They differ only in the options `optionsFor(scope)` returns, which
// is how the host /tmp mount reaches checks and never the model. Callers see sandboxes, not worktree plumbing.
export async function openTaskSandboxes({
  createWorktree,
  worktree: { cwd, branch, baseBranch },
  sandboxProvider,
  optionsFor,
  discardWorktree,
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
