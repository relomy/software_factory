// An Explore run whose resumed turn threw never reports a partial token count as complete (#1449): the real runner reads
// the first turn's session, its resumed turn throws, and the run record the run prints says the tokens are not reported.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { writeSession } from "./run-summary-fixtures.ts";
import { fields } from "./shape-parsers.ts";

test("an Explore run whose resumed turn throws reports its tokens as not reported", async (t) => {
  const f = await exploreFixture(t);
  // The first turn has usage in its session file and no result block; its resumed turn throws.
  const harness = await agentPhaseHarness(
    async () => {
      await writeSession(
        join(
          harness.runner.claudeSessionStorage.hostProjectsDir,
          "project",
          "sess-1.jsonl",
        ),
      );
      return {
        stdout: "I will look at the loader next.",
        commits: [],
        iterations: [{ sessionId: "sess-1" }],
        resume: async () => {
          throw Object.assign(new Error("claude exited with code 1"), {
            name: "AgentError",
          });
        },
      };
    },
    { provider: "claude", exploration: true, checks: [] },
  );
  try {
    f.dependencies.createPhaseRunner = async () => ({
      run: (phase: string, request: PhaseContext) =>
        harness.runner.run(phase, {
          ...request,
          head: harness.head,
          currentHead: harness.head,
          modelSelection: undefined,
        }),
      close: async () => {},
    });
    const log = t.mock.method(console, "log", () => {});
    const exitCode = await main(f.args, f.dependencies);
    const printed = fields(
      JSON.parse(String(log.mock.calls.at(-1)?.arguments[0])),
      "the printed summary",
    );
    assert.equal(exitCode, 1);
    assert.match(
      String(printed.error),
      /Resuming the model after a turn with no valid result failed/u,
    );
    assert.deepEqual(fields(printed.runRecord, "runRecord").cost, {
      run: "not-reported",
      phases: [{ name: "exploration", attempt: 1, tokens: "not-reported" }],
    });
  } finally {
    await harness.cleanup();
  }
});
