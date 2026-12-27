// An implement run's review resumes its session for the check turn before any Continuation or correction exists. A check
// turn that returns nothing ends the phase before its session is read again, so the phase's evidence must say that the
// session's record is unavailable (#1449). `phase-resumed-turn-tokens.test.ts` covers a check turn that never returns.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { unavailableModelCommands } from "./model-commands.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import { fields } from "./shape-parsers.ts";

test("a Claude check turn that returns nothing leaves evidence saying the review session's record is unavailable", async () => {
  const turn = (stdout: string) => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
  });
  const harness = await agentPhaseHarness(
    async () => ({ ...turn("Reviewed."), resume: async () => turn("  ") }),
    { provider: "claude" },
  );
  const evidence: unknown[] = [];
  try {
    await assert.rejects(
      harness.runner.run(
        "review",
        phaseContext(harness.head, {
          captureEvidence: async (item: unknown) => {
            evidence.push(item);
            return undefined;
          },
        }),
      ),
    );
    assert.deepEqual(
      fields(evidence.at(-1), "evidence").modelCommands,
      unavailableModelCommands(),
    );
  } finally {
    await harness.cleanup();
  }
});
