// Pins which phases start Claude with `--effort`: Review pins `high`, every other phase starts without the flag.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";

type Agent = Parameters<ModelTurn>[0]["agent"] & {
  buildPrintCommand: (options: {
    prompt: string;
    dangerouslySkipPermissions: boolean;
  }) => { command: string };
};

// The command of the first agent a phase's turn received. The turn's reply is unusable; only the agent is read.
async function firstTurnCommand(
  phase: string,
  extra: { prReview?: boolean } = {},
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factory-effort-test-"));
  const claudeTokenFile = join(directory, "token");
  await writeFile(claudeTokenFile, "not-a-real-token", { mode: 0o600 });
  let agent: Agent | undefined;
  const harness = await agentPhaseHarness(
    async (options) => {
      agent ??= options.agent as Agent;
      return { stdout: "", commits: [] };
    },
    {
      model: "sonnet",
      modelSelection: { provider: "claude", model: "sonnet" },
      codexHome: undefined,
      claudeTokenFile,
    },
  );
  try {
    await harness.runner
      .run(
        phase,
        phaseContext(harness.head, {
          captureEvidence: async () => undefined,
          ...extra,
        }),
      )
      .catch(() => undefined);
    return agent!.buildPrintCommand({
      prompt: "PROMPT",
      dangerouslySkipPermissions: true,
    }).command;
  } finally {
    await harness.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}

describe("the Claude effort of a phase turn", () => {
  // The pull request review (ADR 0019): high effort, and no result schema on the prose turn, which its resumed turns keep.
  test("a pull request review's first turn runs at --effort high with no result schema", async () => {
    const command = await firstTurnCommand("review", { prReview: true });
    assert.match(command, /'--effort' 'high'|--effort high/u);
    assert.doesNotMatch(command, /json-schema/u);
  });

  test("the implement run's review turn is still given its result schema", async () => {
    assert.match(await firstTurnCommand("review"), /json-schema/u);
  });

  test("a Review turn runs claude with --effort high", async () => {
    assert.match(
      await firstTurnCommand("review"),
      /'--effort' 'high'|--effort high/u,
    );
  });

  for (const phase of ["implementation", "exploration", "correction"]) {
    test(`a ${phase} turn starts without an effort flag`, async () => {
      assert.doesNotMatch(await firstTurnCommand(phase), /--effort/u);
    });
  }
});
