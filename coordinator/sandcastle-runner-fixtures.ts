import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import type { RunnerOptions } from "./sandcastle-runner-fakes.ts";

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

export function runnerWith(extra: Partial<RunnerOptions>) {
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
