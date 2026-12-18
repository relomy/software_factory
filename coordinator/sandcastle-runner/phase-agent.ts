// The agent a model turn of a phase starts with: Claude or Codex, with the result schema it must end with when it has
// one (Claude inline, Codex by the file beside the agent's TMPDIR), recording the turn's final message when asked.
// Private to `coordinator/sandcastle-runner/agent-turns.ts`.
import { codex } from "@ai-hero/sandcastle";
import type { ResultSchema } from "../result-schema.ts";
import { agentTempEnvironment } from "./agent-phase-preflight.ts";
import { factoryClaudeAgent } from "./claude-agent.ts";
import type { finalMessageRecorder } from "./final-message.ts";

// The runner members the agent reads; the runner class satisfies this structurally.
interface AgentRunner {
  model: string;
  modelSelection: { provider: string };
  claudeSessionStorage: { hostProjectsDir: string };
  codexSessionStorage: unknown;
  readClaudeToken: () => Promise<string | undefined>;
}

export async function phaseAgent(
  runner: AgentRunner,
  {
    phase,
    agentTempDirectory,
    recorder,
    recording,
    schema,
    schemaPath,
  }: {
    phase: string;
    agentTempDirectory: string | undefined;
    recorder: ReturnType<typeof finalMessageRecorder>;
    recording: boolean;
    schema: ResultSchema | undefined;
    schemaPath: string | undefined;
  },
) {
  return recorder.record(
    recording,
    runner.modelSelection.provider === "claude"
      ? factoryClaudeAgent(
          runner.model,
          runner.claudeSessionStorage,
          agentTempDirectory!,
          (await runner.readClaudeToken())!,
          schema,
          phase,
        )
      : codex(runner.model, {
          captureSessions: true,
          sessionStorage: runner.codexSessionStorage as never,
          ...(schemaPath ? { extraArgs: ["--output-schema", schemaPath] } : {}),
          ...(agentTempDirectory
            ? { env: agentTempEnvironment(agentTempDirectory) }
            : {}),
        }),
  );
}
