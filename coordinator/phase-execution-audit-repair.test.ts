// The review phase through `makePhaseExecution` and the real runner, with fake model turns: a result that lacks its
// audit gets exactly one repair turn in the same session, and when pull request text also breaks a rule, that one
// turn's message names both.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makePhaseExecution } from "./phase-execution.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { task } from "./prompts-fixture.ts";
import { reviewPrTextFields } from "./pull-request-text-fixtures.ts";
import {
  block,
  continuationHarness,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

const AUDIT = {
  commandsRun: [],
  red: [],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun: [],
};
const reviewed = (extra: Record<string, unknown>) =>
  block(JSON.stringify({ result: "reviewed", summary: "s", ...extra }));

let repairs: number | null | undefined;
let recorded: { reviewGate?: { auditMissing?: number }; reviewAudit?: unknown };

// Runs the review phase through `makePhaseExecution`, its runner being the real one over fake turns.
async function reviewThroughPhase(
  turns: Parameters<typeof continuationHarness>[0],
  publication: { closes: string } | undefined,
) {
  const harness = await continuationHarness(turns);
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-audit-repair-"));
  const state = {
    taskId: task.id,
    status: "running",
    currentHead: harness.head,
    startingCommit: harness.head,
    correctionCycles: 0,
    history: [],
    checkAttempts: [],
    events: [],
    reviewedHeads: [],
  };
  try {
    const { phase } = makePhaseExecution({
      state: state as never,
      statePath: join(stateDirectory, "state.json"),
      stateDirectory,
      task,
      options: {},
      phaseRunner: {
        run: (name: string, context: PhaseContext) =>
          harness.runner.run(name, {
            ...harness.context,
            ...context,
          } as never) as never,
      },
      publication,
      acceptOnce: () => undefined,
      observe: () => {},
      observationIdentity: () => ({}),
      phaseObservation: () => undefined,
    });
    await phase("review").catch(() => {});
    recorded = state as typeof recorded;
    repairs = (state as { reviewGate?: { repairs?: number | null } }).reviewGate
      ?.repairs;
    return resumePrompts(harness).map((call) => call.prompt ?? "");
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("a review result without an audit gets exactly one repair turn that names the gap", async () => {
  const prompts = await reviewThroughPhase(
    {
      first: () => ({ stdout: reviewed({}) }),
      resumed: () => ({ stdout: reviewed({ audit: AUDIT }) }),
    },
    undefined,
  );
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /`audit` member is missing/);
});

test("a review result with an audit gets no repair turn", async () => {
  const prompts = await reviewThroughPhase(
    {
      first: () => ({ stdout: reviewed({ audit: AUDIT }) }),
      resumed: () => ({ stdout: reviewed({ audit: AUDIT }) }),
    },
    undefined,
  );
  assert.deepEqual(prompts, []);
});

test("pull request text that breaks a rule and a missing audit are named in the one correction message", async () => {
  const prompts = await reviewThroughPhase(
    {
      first: ({ moveHead, committed }) => {
        moveHead();
        return {
          stdout: reviewed({
            ...reviewPrTextFields,
            prMergeDanger: "Closes #5",
          }),
          commits: [{ sha: committed }],
        };
      },
      resumed: () => ({
        stdout: reviewed({ ...reviewPrTextFields, audit: AUDIT }),
      }),
    },
    { closes: "#9" },
  );
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /pull request text/i);
  assert.match(prompts[0]!, /`audit` member is missing/);
});

test("the gate counts the correction turn as one repair", async () => {
  await reviewThroughPhase(
    {
      first: () => ({ stdout: reviewed({}) }),
      resumed: () => ({ stdout: reviewed({ audit: AUDIT }) }),
    },
    undefined,
  );
  assert.equal(repairs, 1);
});

test("a resumed continuation for a missing result is not a repair", async () => {
  await reviewThroughPhase(
    {
      first: () => ({ stdout: "no result block" }),
      resumed: () => ({ stdout: reviewed({ audit: AUDIT }) }),
    },
    undefined,
  );
  assert.equal(repairs, 0);
});

test("the audit in a review result reaches the gate and the run record", async () => {
  await reviewThroughPhase(
    {
      first: () => ({ stdout: reviewed({ audit: AUDIT }) }),
      resumed: () => ({ stdout: reviewed({ audit: AUDIT }) }),
    },
    undefined,
  );
  assert.equal(recorded.reviewGate?.auditMissing, 0);
  assert.deepEqual(recorded.reviewAudit, AUDIT);
});
