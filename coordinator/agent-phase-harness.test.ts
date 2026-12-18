// The shared runner harness runs the agent production runs by default, and the other provider when a test asks.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";

type PrintingAgent = Parameters<ModelTurn>[0]["agent"] & {
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
  }) => { command: string };
};

// The agent the first turn of a phase received, and the harness it ran in.
async function firstAgent(options?: Parameters<typeof agentPhaseHarness>[1]) {
  let agent: Parameters<ModelTurn>[0]["agent"] | undefined;
  const harness = await agentPhaseHarness(async (turn) => {
    agent ??= turn.agent;
    return { stdout: "", commits: [] };
  }, options);
  await harness.runner
    .run(
      "implementation",
      phaseContext(harness.head, { captureEvidence: async () => undefined }),
    )
    .catch(() => undefined);
  return { agent: agent!, harness };
}

test("with no option the harness runs the Claude agent with the model production uses for Review", async () => {
  const selection = allowedModelSelection(DEFAULT_MODELS.review);
  assert.equal(selection.provider, "claude");
  const { agent, harness } = await firstAgent();
  try {
    assert.equal(agent.name, "claude-code");
    assert.deepEqual(harness.runner.modelSelection, selection);
    assert.equal(harness.runner.model, selection.model);
    // The model reaches the command the agent runs, not only the runner's options.
    assert.match(
      (agent as PrintingAgent).buildPrintCommand({
        prompt: "p",
        dangerouslySkipPermissions: true,
      }).command,
      new RegExp(`--model '${selection.model}'`, "u"),
    );
    assert.equal(harness.claudeToken, "not-a-real-token");
    await access(harness.claudeTokenFile!);
  } finally {
    await harness.cleanup();
  }
  // `cleanup` removes the fake token file it created.
  await assert.rejects(access(harness.claudeTokenFile!), { code: "ENOENT" });
});

test('provider: "codex" runs the Codex agent', async () => {
  const { agent, harness } = await firstAgent({ provider: "codex" });
  try {
    assert.equal(agent.name, "codex");
    assert.equal(harness.runner.modelSelection.provider, "codex");
    assert.ok(harness.codexHome);
    assert.equal(harness.claudeTokenFile, undefined);
  } finally {
    await harness.cleanup();
  }
});
