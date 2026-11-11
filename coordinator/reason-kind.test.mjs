import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";

// One assertion per `finish(..., "needs-human")` call in the engine: the ended state carries the reason
// kind. Calls that need a published pull request (final checks, reviewer question, invalid PR text) are
// asserted in final-review.test.mjs next to their existing scenarios.

const task = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: { head: "1".repeat(40) },
};
const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const implemented = (head) => ({
  result: "implemented",
  head,
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
});

async function endedState(script, options = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-reason-kind-"));
  try {
    return await runTask(
      task,
      {
        async run(phase, context) {
          const outcome = await script(phase, context);
          if (outcome) return outcome;
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation") return implemented("3".repeat(40));
          if (phase === "checks") return { result: "passed" };
          return { result: "approved", reviewedHead: context.currentHead };
        },
      },
      stateDirectory,
      { coordinatorIdentity, ...options }
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const question = { result: "question", questions: ["Which one?"] };

test("a readiness question ends needs-human with reason kind question", async () => {
  const state = await endedState((phase) =>
    phase === "readiness" ? question : undefined
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "question");
});

test("an implementation question ends needs-human with reason kind question", async () => {
  const state = await endedState((phase) =>
    phase === "implementation" ? question : undefined
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "question");
});

test("a checks question ends needs-human with reason kind question", async () => {
  const state = await endedState((phase) =>
    phase === "checks" ? question : undefined
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "question");
});

test("a correction question ends needs-human with reason kind question", async () => {
  const state = await endedState(
    (phase) => (phase === "correction" ? question : undefined),
    {
      hookGate: async () => ({ detected: true, evidence: ["rejected"] }),
    }
  );
  assert.equal(state.status, "needs-human");
  assert.deepEqual(state.questions, ["Which one?"]);
  assert.equal(state.reasonKind, "question");
});

test("a review question without a pull request ends needs-human with reason kind question", async () => {
  const state = await endedState((phase, context) =>
    phase === "review"
      ? { ...question, reviewedHead: context.currentHead }
      : undefined
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "question");
});

test("a hook bypass that correction cannot fix ends needs-human with reason kind correction-exhausted", async () => {
  let corrections = 0;
  const state = await endedState(
    (phase) =>
      phase === "correction"
        ? implemented(String(3 + ++corrections).repeat(40))
        : undefined,
    { hookGate: async () => ({ detected: true, evidence: ["rejected"] }) }
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "correction-exhausted");
});

test("a run that is not a needs-human end carries no reason kind", async () => {
  const state = await endedState(() => undefined);
  assert.equal(state.status, "human-review");
  assert.equal(state.reasonKind, undefined);
});
