import { SandcastlePhaseRunner } from "./sandcastle-runner.mjs";

export const task = {
  id: "check-retention-test",
  request: "Run the configured check.",
  input: { head: "1".repeat(40) },
};

export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};

// For tests that stub open(): checks run in a bare fake sandbox and no setup is involved.
export function stubChecksSandbox(runner) {
  runner.taskSandboxes = { withChecks: async (use) => use({ name: "checks" }) };
}

// Stands in for open(): one fake sandbox serves as both the model and the checks sandbox.
export function useSandbox(runner, sandbox) {
  runner.sandbox = sandbox;
  runner.taskSandboxes = {
    model: sandbox,
    withChecks: async (use) => use(sandbox),
    close: async () => {
      runner.sandbox = undefined;
      await sandbox.close();
    },
  };
}

// These runners have no real source repository; the guard has its own tests, so it passes work straight through.
export function withoutGuard(runner) {
  runner.guard = { around: (work) => work() };
  return runner;
}

export function makeRunner() {
  return withoutGuard(
    new SandcastlePhaseRunner({
      task,
      repositoryPath: "/repo",
      branch: "factory/check-test",
      model: "gpt-6-luna",
      codexHome: "/task/codex-home",
      checks: ["npm test"],
      diagnosticsDirectory: "/task/diagnostics",
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
    })
  );
}

export function runnerWith(extra) {
  return () =>
    new SandcastlePhaseRunner({
      task,
      repositoryPath: "/repo",
      branch: "factory/check-test",
      model: "gpt-6-luna",
      codexHome: "/task/codex-home",
      checks: ["npm test"],
      diagnosticsDirectory: "/task/diagnostics",
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      ...extra,
    });
}
