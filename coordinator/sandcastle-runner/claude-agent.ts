// The Claude agent of a phase turn. Private to `coordinator/sandcastle-runner.ts`.
import { claudeCode } from "@ai-hero/sandcastle";
import type { ResultSchema } from "../result-schema.ts";
import { agentTempEnvironment } from "./agent-phase-preflight.ts";

// Claude Code settings (inline JSON for `--settings`) that blank the commit and pull request attribution, so no
// `Co-Authored-By` trailer is added. Commits keep the factory host account's git identity (ADR 0013).
export const NO_AI_ATTRIBUTION_SETTINGS = JSON.stringify({
  attribution: { commit: "", pr: "" },
});

// The Claude agent every phase turn runs: unattended under Seatbelt, with the task-owned temporary directory and the
// subscription token in its provider env only. With a `resultSchema`, Claude must end the turn with a result that
// fits it; Sandcastle appends the flag to the resumed turn's command as well.
export function factoryClaudeAgent(
  model: string,
  sessionStorage: { hostProjectsDir: string },
  agentTempDirectory: string,
  token: string,
  resultSchema?: ResultSchema
) {
  return claudeCode(model, {
    extraArgs: [
      "--settings",
      NO_AI_ATTRIBUTION_SETTINGS,
      ...(resultSchema ? ["--json-schema", JSON.stringify(resultSchema)] : []),
    ],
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
