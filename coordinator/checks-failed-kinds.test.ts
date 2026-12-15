// Every way a run ends checks-failed with the fixture runner, the one reason kind it saves, and what retry answers for
// it. A record saved before kinds keeps the answer retry derived from the check facts; a saved kind names its own basis
// (`unknown-failures` and `correction-budget-spent` retry on new issue input).
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import { abortedAtFailingChecks } from "./engine-fixtures.ts";
import {
  coordinatorIdentity,
  corrected,
  correctedAgain,
  correctionRun,
  failing,
  implemented,
  inTemporaryState,
  passed,
  setupFinding,
  startingCommit,
  task,
} from "./check-correction-fixture.ts";
import {
  notRetryable,
  publicationActivity,
  retryAnswer,
  withoutReasonKind,
} from "./checks-failed-kinds-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";

const setupFailure = (extra: Record<string, unknown> = {}) =>
  Object.assign(new Error("Setup command failed (exit code 1): npm ci"), {
    setupFailure: {
      command: "npm ci",
      exitCode: 1,
      timedOut: false,
      output: "boom",
      ...extra,
    },
  });

// The setup baseline the starting commit gives when its own setup fails: the `setup` check ran there, no other did.
const setupFailedBaseline = {
  ...failing(setupFinding(1)),
  setupFailure: { command: "npm ci", exitCode: 1, timedOut: false, output: "" },
};

test("pre-existing failures alone end checks-failed retryable as pre-existing", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      checks: {
        [startingCommit]: failing("check-01 lint"),
        [implemented]: failing("check-01 lint"),
      },
    })(stateDirectory);
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "pre-existing");
    assert.deepEqual(retryAnswer(state), { basis: "pre-existing" });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), {
      basis: "pre-existing",
    });
  });
});

test("unknown failures alone end checks-failed not retryable", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      checks: {
        [startingCommit]: () => {
          throw new Error("baseline worktree failed");
        },
        [implemented]: failing("check-01 lint"),
      },
    })(stateDirectory);
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    // The saved kind names the basis, which needs a new issue comment (the fixture's task has one); a record saved
    // before kinds has no derivable basis.
    assert.deepEqual(retryAnswer(state), { basis: state.reasonKind });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), notRetryable);
  });
});

test("a mix of pre-existing and unknown failures ends checks-failed, retryable only on its saved kind", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const { state } = await correctionRun({
      checks: {
        [startingCommit]: setupFailedBaseline,
        [implemented]: failing(setupFinding(1), "check-01 lint"),
      },
    })(stateDirectory);
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.deepEqual(
      state.checkAttempts
        .at(-1)
        ?.attribution?.map(
          ({ attribution }: { attribution?: string }) => attribution,
        ),
      ["pre-existing", "unknown"],
    );
    // The saved kind names the basis, which needs a new issue comment (the fixture's task has one); a record saved
    // before kinds has no derivable basis.
    assert.deepEqual(retryAnswer(state), { basis: state.reasonKind });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), notRetryable);
  });
});

test("a mix of pre-existing and unknown failures after the correction budget is spent ends checks-failed with unknown failures", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const bypass = {
      detected: true,
      evidence: ["commit-msg rejects this commit"],
      hookChanges: [],
    };
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: setupFailedBaseline,
        [implemented]: passed,
        [corrected]: passed,
        [correctedAgain]: failing(setupFinding(1), "check-01 lint"),
      },
      options: { hookGate: async () => bypass },
    })(stateDirectory);
    assert.equal(state.status, "checks-failed");
    assert.equal(state.correctionCycles, 2);
    assert.equal(calls.filter((call) => call === "correction").length, 2);
    assert.deepEqual(
      state.checkAttempts
        .at(-1)
        ?.attribution?.map(
          ({ attribution }: { attribution?: string }) => attribution,
        ),
      ["pre-existing", "unknown"],
    );
    assert.equal(state.reasonKind, "unknown-failures");
    // The saved kind names the basis, which needs a new issue comment (the fixture's task has one); a record saved
    // before kinds has no derivable basis.
    assert.deepEqual(retryAnswer(state), { basis: state.reasonKind });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), notRetryable);
  });
});

test("an introduced failure the correction budget cannot fix ends checks-failed, retryable only on its saved kind", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const stillFailing = failing("check-01 lint");
    const { state, calls } = await correctionRun({
      checks: {
        [startingCommit]: passed,
        [implemented]: stillFailing,
        ["4".repeat(40)]: stillFailing,
        ["5".repeat(40)]: stillFailing,
      },
    })(stateDirectory);
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "correction-budget-spent");
    assert.equal(calls.filter((call) => call === "correction").length, 2);
    // The saved kind names the basis, which needs a new issue comment (the fixture's task has one); a record saved
    // before kinds has no derivable basis.
    assert.deepEqual(retryAnswer(state), { basis: state.reasonKind });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), notRetryable);
  });
});

test("a setup failure in the model sandbox before any phase ends checks-failed retryable as setup", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const state = await runTask(
      task,
      {
        async run() {
          throw setupFailure();
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "setup-on-starting-commit");
    assert.deepEqual(retryAnswer(state), { basis: "setup" });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), { basis: "setup" });
  });
});

test("a setup failure in the model sandbox after the implementation completed ends checks-failed, retryable only on its saved kind", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const state = await runTask(
      task,
      {
        async run(phase) {
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implemented,
              prTitle: "feat: update behavior",
              prSummary: "Change\n\n```text\nsave\n```",
              prEvidence: "Before and after",
              prMergeDanger: "Door and scope",
            };
          throw setupFailure();
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.partialDeepStrictEqual(state.setupFailure, {
      commit: startingCommit,
    });
    // The saved kind names the basis, which needs a new issue comment (the fixture's task has one); a record saved
    // before kinds has no derivable basis.
    assert.deepEqual(retryAnswer(state), { basis: state.reasonKind });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), notRetryable);
  });
});

test("a browser review setup failure on a later head ends checks-failed, retryable only on its saved kind", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implemented,
              prTitle: "feat: update behavior",
              prSummary: "Change\n\n```text\nsave\n```",
              prEvidence: "Before and after",
              prMergeDanger: "Door and scope",
            };
          if (phase === "checks") return passed;
          throw setupFailure({ commit: context.currentHead });
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.equal(state.failedStage, "setup");
    assert.partialDeepStrictEqual(state.setupFailure, { commit: implemented });
    assert.deepEqual(retryAnswer(state), publicationActivity);
    assert.deepEqual(
      retryAnswer(withoutReasonKind(state)),
      publicationActivity,
    );
  });
});

test("an operator abort at an introduced check failure ends checks-failed, retryable only on its saved kind", async () => {
  await inTemporaryState(async (stateDirectory) => {
    const aborted = abortedAtFailingChecks();
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return {
              result: "implemented",
              head: implemented,
              prTitle: "feat: update behavior",
              prSummary: "Change\n\n```text\nsave\n```",
              prEvidence: "Before and after",
              prMergeDanger: "Door and scope",
            };
          if (context.baseline) return passed;
          return aborted.failingChecks(failing("check-01 lint"));
        },
      },
      stateDirectory,
      { coordinatorIdentity, signal: aborted.signal },
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.reasonKind, "unknown-failures");
    assert.equal(state.correctionCycles, 0);
    // The saved kind names the basis, which needs a new issue comment (the fixture's task has one); a record saved
    // before kinds has no derivable basis.
    assert.deepEqual(retryAnswer(state), { basis: state.reasonKind });
    assert.deepEqual(retryAnswer(withoutReasonKind(state)), notRetryable);
  });
});
