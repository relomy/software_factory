// The Claude agent of a phase turn. Private to `coordinator/sandcastle-runner.ts`.
import { claudeCode } from "@ai-hero/sandcastle";
import type { ResultSchema } from "../result-schema.ts";
import { shellQuote } from "../shell-quote.ts";
import {
  agentTempEnvironment,
  claudeHookPath,
  claudeShellEnvironment,
} from "./agent-phase-preflight.ts";

// The built-in tools a Claude phase starts with, `--tools`; a result schema adds `StructuredOutput`. An allowlist, so a
// tool a newer CLI adds does not reach a phase. A phase prompt must not ask for any other
// (coordinator/sandcastle-runner-claude-tools.test.ts). This, dropping the built-in skills and turning auto-memory off
// trim each request's fixed context.
export const CLAUDE_TOOLS = ["Bash", "Read", "Edit", "Write"] as const;
const CLAUDE_TRIMMING_ARGS = [
  "--disable-slash-commands",
  "--tools",
  CLAUDE_TOOLS.join(","),
];

// The effort each phase pins, `--effort`. Review pins `high`: on one Review prompt the service's drifting default
// caught the broken tests in 1 of 3 runs and `high` in 3 of 3. Explore pins `high` because at the default it made 8 to
// 11 tool calls where the same prompt run headless made 29 to 68; whether effort is the cause is still open (#946).
// A phase absent here starts without the flag.
const CLAUDE_EFFORT_BY_PHASE: Readonly<Record<string, "high">> = {
  review: "high",
  exploration: "high",
};

// The Claude agent every phase turn runs: unattended under Seatbelt, with the task-owned temporary directory and the
// subscription token in its provider env only. Its shell reads the task's `.zshenv` through `ZDOTDIR`, and a `Bash`
// hook blocks writes to `/tmp`. With a `resultSchema`, Claude must end the turn with a result that
// fits it; Sandcastle appends the flag to the resumed turn's command as well.
export function factoryClaudeAgent(
  model: string,
  sessionStorage: { hostProjectsDir: string },
  agentTempDirectory: string,
  token: string,
  resultSchema?: ResultSchema,
  phase?: string,
) {
  const effort =
    phase === undefined ? undefined : CLAUDE_EFFORT_BY_PHASE[phase];
  return claudeCode(model, {
    ...(effort ? { effort } : {}),
    // Sandcastle renders `config` as inline `--settings`. Blank attribution adds no `Co-Authored-By` trailer; commits
    // keep the factory host account's git identity (ADR 0013). `showThinkingSummaries` makes `-p` mode keep the
    // thinking text in the session transcript and the stream; without it each thinking block is empty.
    config: {
      attribution: { commit: "", pr: "" },
      showThinkingSummaries: true,
      // Blocks a Bash command that writes to `/tmp`, which the model sandbox denies (ADR 0004).
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: `${shellQuote(process.execPath)} ${shellQuote(claudeHookPath(agentTempDirectory))}`,
              },
            ],
          },
        ],
      },
    },
    extraArgs: [
      ...CLAUDE_TRIMMING_ARGS,
      ...(resultSchema ? ["--json-schema", JSON.stringify(resultSchema)] : []),
    ],
    captureSessions: true,
    sessionStorage,
    permissionMode: "bypassPermissions",
    env: {
      ...agentTempEnvironment(agentTempDirectory),
      ...claudeShellEnvironment(agentTempDirectory),
      CLAUDE_CODE_TMPDIR: agentTempDirectory,
      CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      // Trial for #1459: turns off on-demand tool loading, `DeferredToolPlaceholder`, which a local fake-API test showed
      // in the request; whether it causes calls to tools that do not exist is unproven.
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_OAUTH_TOKEN: token,
    },
  });
}
