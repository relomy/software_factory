// An Explore run whose resumed turn ended without returning never reports a partial token count as complete (#1449): the
// real runner reads the first turn's session, its resumed turn throws or the run's deadline passes during it, and the
// run record the run prints says the tokens are not reported.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { crash } from "./resumed-turn-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { writeSession } from "./run-summary-fixtures.ts";
import { fields } from "./shape-parsers.ts";

const DEADLINE_MS = 30 * 60_000;

// Runs Explore with the real runner: its first turn has usage in its session file and no result block, and its resumed
// turn is `resume`. Gives the exit code, the error and the record it printed.
async function explore(t: TestContext, resume: () => Promise<unknown>) {
  const f = await exploreFixture(t);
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
        resume,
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
    log.mock.restore();
    return {
      exitCode,
      error: String(printed.error),
      record: fields(printed.runRecord, "runRecord"),
    };
  } finally {
    await harness.cleanup();
  }
}

const NOT_REPORTED = {
  run: "not-reported",
  phases: [{ name: "exploration", attempt: 1, tokens: "not-reported" }],
};

test("a Claude Explore run whose resumed turn throws reports its tokens as not reported", async (t) => {
  const run = await explore(t, async () =>
    crash({ deadline: new AbortController(), commit: () => {} }),
  );
  assert.equal(run.exitCode, 1);
  assert.match(
    run.error,
    /Resuming the model after a turn with no valid result failed/u,
  );
  assert.deepEqual(run.record.cost, NOT_REPORTED);
});

test("a Claude Explore run whose deadline passes during its resumed turn reports its tokens as not reported", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const run = await explore(t, async () => {
    t.mock.timers.tick(DEADLINE_MS);
    return await new Promise(() => {});
  });
  assert.equal(run.exitCode, 1);
  assert.equal(
    fields(run.record.explore, "explore").terminationReason,
    "deadline",
  );
  assert.deepEqual(run.record.cost, NOT_REPORTED);
});
