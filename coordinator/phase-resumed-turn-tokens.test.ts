// A phase whose resumed turn ended without returning never reports a partial token count as complete (#1449): the real
// runner reads a first turn's session, its resumed turn throws or is cut off by the deadline, and the run record the
// phase's own evidence handling leaves says the tokens are not reported.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { makePhaseExecution } from "./phase-execution.ts";
import { task } from "./prompts-fixture.ts";
import { composeRunRecord } from "./run-record.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { writeSession } from "./run-summary-fixtures.ts";

const COMMIT = "a".repeat(40);
const PUBLISHED = "b".repeat(40);

// How the resumed turn ends: it throws, or the run's deadline passes during it.
// The error the phase fails with is the run's own: a throw is reported as a failed resume, a deadline stays as it was.
const ENDS = {
  throws: {
    end: (): never => {
      throw Object.assign(new Error("claude exited with code 1"), {
        name: "AgentError",
      });
    },
    failure: /Resuming the model after a turn with no valid result failed/u,
  },
  "is cut off by the deadline": {
    end: (deadline: AbortController): never => {
      deadline.abort(new Error("deadline"));
      throw new Error("aborted");
    },
    failure: /^Error: (aborted|deadline)$/u,
  },
};

// Runs `phase` with the real runner: its first turn has usage in its session file and `reply` as its answer, and its
// resumed turn ends as `end` says. The phase's own saved state is composed into the run record, whose tokens are
// returned with the error the phase failed with.
async function failedPhase(
  phase: "implementation" | "review",
  reply: string,
  end: (deadline: AbortController) => never,
) {
  const deadline = new AbortController();
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resumed-"));
  const harness = await agentPhaseHarness(
    async () => {
      const projects = harness.runner.claudeSessionStorage.hostProjectsDir;
      await writeSession(join(projects, "project", "sess-1.jsonl"));
      return {
        stdout: reply,
        commits: [],
        iterations: [{ sessionId: "sess-1" }],
        resume: async () => end(deadline),
      };
    },
    { provider: "claude", scriptedStandards: false },
  );
  try {
    // The implement run's review also has a standards review session, with its own usage.
    await writeSession(
      join(
        harness.runner.claudeSessionStorage.hostProjectsDir,
        "project",
        "standards-session.jsonl",
      ),
    );
    const state = {
      taskId: task.id,
      status: "running",
      currentHead: PUBLISHED,
      startingCommit: COMMIT,
      correctionCycles: 0,
      history: [],
      checkAttempts: [],
      events: [],
      reviewedHeads: [],
      publication: {
        commit: PUBLISHED,
        pullRequest: { number: 7, url: "u", draft: true },
      },
    };
    const { phase: run } = makePhaseExecution({
      state,
      statePath: join(stateDirectory, "state.json"),
      stateDirectory,
      task,
      options: {},
      signal: deadline.signal,
      phaseRunner: {
        run: async (name: string, context: PhaseContext) => {
          await harness.runner.run(name, {
            ...context,
            head: harness.head,
            currentHead: harness.head,
            signal: deadline.signal,
          });
          throw new Error("the resumed turn should have failed the phase");
        },
      },
      publication: { closes: "#9" },
      acceptOnce: () => undefined,
      observe: () => {},
      observationIdentity: () => ({}),
      phaseObservation: () => undefined,
    });
    const error = await (
      phase === "review" ? run("review") : run("implementation")
    ).then(
      () => assert.fail("the phase should have failed"),
      (thrown: unknown) => thrown,
    );
    const record = composeRunRecord(state);
    return { error, tokens: record.cost.phases.at(-1)?.tokens };
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

for (const [how, { end, failure }] of Object.entries(ENDS)) {
  test(`an Implement phase whose resumed turn ${how} reports its tokens as not reported`, async () => {
    const { error, tokens } = await failedPhase(
      "implementation",
      "I will move on to the fixes next.",
      end,
    );
    assert.match(String(error), failure);
    assert.equal(tokens, "not-reported");
  });

  test(`a Review phase whose check turn ${how} reports its tokens as not reported`, async () => {
    const { error, tokens } = await failedPhase("review", "Reviewed.", end);
    assert.match(String(error), failure);
    assert.equal(tokens, "not-reported");
  });
}
