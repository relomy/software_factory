// The Claude agent of a phase turn. Private to `coordinator/sandcastle-runner.ts`.
import { claudeCode } from "@ai-hero/sandcastle";
import { agentTempEnvironment } from "./agent-phase-preflight.ts";

// The Claude agent every phase turn runs: unattended under Seatbelt, with the task-owned temporary directory and the
// subscription token in its provider env only.
export function factoryClaudeAgent(
  model: string,
  sessionStorage: { hostProjectsDir: string },
  agentTempDirectory: string,
  token: string
) {
  return claudeCode(model, {
    captureSessions: true,
    sessionStorage,
    permissionMode: "bypassPermissions",
    env: {
      ...agentTempEnvironment(agentTempDirectory),
      CLAUDE_CODE_TMPDIR: agentTempDirectory,
      CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
      CLAUDE_CODE_OAUTH_TOKEN: token,
    },
  });
}
