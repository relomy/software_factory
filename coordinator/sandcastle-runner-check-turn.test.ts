// An implement run's review resumes its session for the check turn before any Continuation or correction exists. A
// check turn that ended without returning leaves the first turn's session record short, so the phase's evidence must
// say that record is unavailable (#1449).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { unavailableModelCommands } from "./model-commands.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";

const outcomes = {
  throws: (): never => {
    throw Object.assign(new Error("claude exited with code 1"), {
      name: "AgentError",
    });
  },
  "is cut off by the deadline": (controller: AbortController): never => {
    controller.abort(new Error("deadline"));
    throw new Error("aborted");
  },
  "returns nothing": () => ({
    stdout: "  ",
    commits: [],
    iterations: [{ sessionId: "sess-1" }],
  }),
};

for (const [name, resume] of Object.entries(outcomes)) {
  test(`a check turn that ${name} leaves evidence saying the review session's record is unavailable`, async () => {
    const controller = new AbortController();
    const harness = await agentPhaseHarness(
      async () => ({
        stdout: "Reviewed.",
        commits: [],
        iterations: [{ sessionId: "sess-1" }],
        resume: async () => resume(controller),
      }),
      { provider: "claude" },
    );
    const evidence: unknown[] = [];
    try {
      await assert.rejects(
        harness.runner.run(
          "review",
          phaseContext(harness.head, {
            signal: controller.signal,
            captureEvidence: async (item: unknown) => {
              evidence.push(item);
              return undefined;
            },
          }),
        ),
      );
      const last = evidence.at(-1);
      assert.ok(typeof last === "object" && last !== null);
      assert.ok("modelCommands" in last);
      assert.deepEqual(last.modelCommands, unavailableModelCommands());
    } finally {
      await harness.cleanup();
    }
  });
}
