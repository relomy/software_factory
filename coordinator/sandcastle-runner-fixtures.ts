import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { providerOptions } from "./sandcastle-runner-fakes.ts";
import type { Provider, RunnerOptions } from "./sandcastle-runner-fakes.ts";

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

// A runner over paths that need not exist, as the provider's: Claude, the factory's default, unless a test names Codex.
export function runnerWith({
  provider = "claude",
  ...extra
}: Partial<RunnerOptions> & { provider?: Provider } = {}) {
  return () =>
    new SandcastlePhaseRunner({
      task,
      repositoryPath: "/repo",
      branch: "factory/check-test",
      ...providerOptions(provider, {
        codexHome: "/task/codex-home",
        claudeTokenFile: "/task/claude-token",
      }),
      checks: ["npm test"],
      diagnosticsDirectory: "/task/diagnostics",
      cacheDirectory: "/task/cache",
      runtimeDirectory: "/task/runtime",
      ...extra,
    });
}
