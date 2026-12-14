// The checks-failed end of a run whose final checks fail after review, with the fixture runner and real Git, the reason
// kind it saves, and what retry answers for it: the answer retry derived before checks-failed ends saved a kind. The end on recovered
// publication is in engine-run-repository-publication.test.mjs, beside its fixture.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  reviewPrText,
  task,
} from "./final-review-fixture.ts";
import {
  publicationActivity,
  retryAnswer,
  withoutReasonKind,
} from "./checks-failed-kinds-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";

test("final checks that fail on the starting commit too end checks-failed after review, not retryable", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "review")
            return {
              result: "reviewed",
              head: await commit(work, "three\n"),
              ...reviewPrText,
              reviewedHead: context.currentHead,
            };
          return context.head === implemented && !context.baseline
            ? { result: "passed" }
            : { result: "failed", findings: ["check-01 lint"] };
        },
      },
      stateDirectory,
      options(work, fakeTracker([])),
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.equal(state.failedStage, "final-checks");
    assert.deepEqual(
      state.checkAttempts
        .at(-1)
        ?.attribution?.map(
          ({ attribution }: { attribution?: string }) => attribution,
        ),
      ["pre-existing"],
    );
    assert.deepEqual(retryAnswer(state), publicationActivity);
    assert.deepEqual(
      retryAnswer(withoutReasonKind(state)),
      publicationActivity,
    );
  }));
