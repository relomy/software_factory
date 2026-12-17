// The Claude agent of a phase turn. Private to `coordinator/sandcastle-runner.ts`.
import { claudeCode } from "@ai-hero/sandcastle";
import type { ResultSchema } from "../result-schema.ts";
import { agentTempEnvironment } from "./agent-phase-preflight.ts";

// The Claude agent every phase turn runs: unattended under Seatbelt, with the task-owned temporary directory and the
// subscription token in its provider env only. With a `resultSchema`, Claude must end the turn with a result that
// fits it; Sandcastle appends the flag to the resumed turn's command as well.
export function factoryClaudeAgent(
  model: string,
  sessionStorage: { hostProjectsDir: string },
  agentTempDirectory: string,
  token: string,
  resultSchema?: ResultSchema,
) {
  return claudeCode(model, {
    // Sandcastle renders `config` as inline `--settings`. Blank attribution adds no `Co-Authored-By` trailer; commits
    // keep the factory host account's git identity (ADR 0013). `showThinkingSummaries` makes `-p` mode keep the
    // thinking text in the session transcript and the stream; without it each thinking block is empty.
    config: {
      attribution: { commit: "", pr: "" },
      showThinkingSummaries: true,
    },
    extraArgs: resultSchema
      ? ["--json-schema", JSON.stringify(resultSchema)]
      : undefined,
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
