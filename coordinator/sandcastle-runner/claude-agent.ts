// The Claude agent of a phase turn. Private to `coordinator/sandcastle-runner.ts`.
import { claudeCode } from "@ai-hero/sandcastle";
import type { ResultSchema } from "../result-schema.ts";
import { agentTempEnvironment } from "./agent-phase-preflight.ts";

// Tools no phase is asked to use. Implement, Review, Explore, architecture review, correction and browser review work
// with `Bash`, `Read`, `Edit`, `Write` and `StructuredOutput`; none names these, and a prompt that did would be
// failed by coordinator/sandcastle-runner-claude-denied-tools.test.ts. `ToolSearch` is denied with the tools it loads
// on demand, listed after it: denying it alone would not remove them. `McpTaskCheck` appears only once `ToolSearch` is
// denied. A new CLI version can add tools this list misses.
// Denying them, the built-in skills and auto-memory trims each request's fixed context.
export const CLAUDE_DENIED_TOOLS = [
  "Skill",
  "Workflow",
  "ScheduleWakeup",
  "ListAgents",
  "ReportFindings",
  "Agent",
  "ToolSearch",
  "CronCreate",
  "CronDelete",
  "CronList",
  "EnterWorktree",
  "ExitWorktree",
  "Monitor",
  "NotebookEdit",
  "PushNotification",
  "RemoteTrigger",
  "SavePlugin",
  "SendMessage",
  "TaskStop",
  "WebFetch",
  "WebSearch",
  "McpTaskCheck",
] as const;
const CLAUDE_TRIMMING_ARGS = [
  "--disable-slash-commands",
  "--disallowedTools",
  CLAUDE_DENIED_TOOLS.join(","),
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
// subscription token in its provider env only. With a `resultSchema`, Claude must end the turn with a result that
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
      CLAUDE_CODE_TMPDIR: agentTempDirectory,
      CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_OAUTH_TOKEN: token,
    },
  });
}
