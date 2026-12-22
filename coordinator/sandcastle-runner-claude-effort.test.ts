// Pins which phases start Claude with `--effort`: Review and Explore pin `high`, every other phase starts without the flag.
import assert from "node:assert/strict";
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
  let agent: Agent | undefined;
  const harness = await agentPhaseHarness(
    async (options) => {
      agent ??= options.agent as Agent;
      return { stdout: "", commits: [] };
    },
    { provider: "claude" },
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
  }
}

describe("the Claude effort of a phase turn", () => {
  // The pull request review (ADR 0019): high effort, and no result schema on the prose turn, which its resumed turns keep.
  test("a pull request review's first turn runs at --effort high with no result schema", async () => {
    const command = await firstTurnCommand("review", { prReview: true });
    assert.match(command, /'--effort' 'high'|--effort high/u);
    assert.doesNotMatch(command, /json-schema/u);
  });

  test("the implement run's review turn has no result schema either (ADR 0021)", async () => {
    assert.doesNotMatch(await firstTurnCommand("review"), /json-schema/u);
  });

  test("a Review turn runs claude with --effort high", async () => {
    assert.match(
      await firstTurnCommand("review"),
      /'--effort' 'high'|--effort high/u,
    );
  });

  test("an Explore turn runs claude with --effort high", async () => {
    assert.match(
      await firstTurnCommand("exploration"),
      /'--effort' 'high'|--effort high/u,
    );
  });

  for (const phase of ["implementation", "correction"]) {
    test(`a ${phase} turn starts without an effort flag`, async () => {
      assert.doesNotMatch(await firstTurnCommand(phase), /--effort/u);
    });
  }
});
