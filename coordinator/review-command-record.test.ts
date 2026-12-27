// The review phase's `tested` criteria checked against the review session's own command record, through the run entry
// point: the record the runner captured as evidence (`modelCommands`) is what downgrades a self-reported `tested`.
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
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { commentAt } from "./final-review-calls-fixture.ts";
import {
  parseModelCommands,
  type ModelCommandsRecord,
} from "./model-commands.ts";
import type { PhaseContext } from "./run-task-types.ts";

const redRun = {
  command: "npm test -- a.test.ts",
  exitCode: 1,
  reverted: "reverted src/a.ts to the base",
};
const covered = {
  criterion: "Posts one comment",
  evidence: "tested",
  location: "a.test.ts: posts one comment",
  redRun,
};

async function review(record: ModelCommandsRecord) {
  let comment = "";
  let state: Awaited<ReturnType<typeof runTask>> | undefined;
  await environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events: TrackerEvent[] = [];
    state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "checks") return { result: "passed" };
          await context.captureEvidence!({ modelCommands: record });
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: context.currentHead,
            findings: [],
            criteria: [covered],
            testFilesRead: [],
          };
        },
      },
      stateDirectory,
      options(work, fakeTracker(events)),
    );
    const names = events.map((event) =>
      Array.isArray(event) ? event[0] : event,
    );
    comment = commentAt(events, names.indexOf("comment")).body;
  });
  const saved = state!;
  return {
    evidence: (saved.reviewCriteria as { evidence: string }[])[0]!.evidence,
    downgraded: (saved.reviewGate as { downgradedTested: number })
      .downgradedTested,
    comment,
  };
}

const matching = [
  { command: "cd repo && npm test -- a.test.ts", exitCode: 1, error: true },
  { command: "npm test -- a.test.ts", exitCode: 0 },
];
const other = [
  { command: "npm test -- missing.test.ts", exitCode: 1, error: true },
  { command: "npm test -- a.test.ts", exitCode: 0 },
];

for (const provider of ["claude", "codex"] as const) {
  test(`a ${provider} review's tested criterion stays tested when its session shows the red run then the pass`, async () => {
    const { evidence, downgraded, comment } = await review({
      provider,
      sessionPath: `/s/${provider}.jsonl`,
      commands: matching,
    });
    assert.equal(evidence, "tested");
    assert.equal(downgraded, 0);
    assert.doesNotMatch(comment, /Downgraded from tested/);
  });

  test(`a ${provider} review's tested criterion without a matching command in its session is downgraded`, async () => {
    const { evidence, downgraded, comment } = await review({
      provider,
      sessionPath: `/s/${provider}.jsonl`,
      commands: other,
    });
    assert.equal(evidence, "inferred");
    assert.equal(downgraded, 1);
    assert.match(comment, /Downgraded from tested to inferred/);
  });

  test(`a ${provider} review whose session record is unavailable downgrades its tested criterion`, async () => {
    const { evidence, comment } = await review({
      provider,
      sessionPath: `/s/${provider}.jsonl`,
      commands: [],
      unavailable: true,
    });
    assert.equal(evidence, "inferred");
    assert.match(comment, /Downgraded from tested.*command record unavailable/);
  });
}

test("a codex review's bash -lc argv, read by the session parser, proves the red run through a redirect", async () => {
  const item = (exit: number) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-01-01T00:00:00.000Z",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          command: ["bash", "-lc", "cd x && npm test -- a.test.ts 2>&1"],
          exit_code: exit,
        },
      },
    });
  const { commands } = parseModelCommands("codex", `${item(1)}\n${item(0)}`);
  const { evidence } = await review({ provider: "codex", commands });
  assert.equal(evidence, "tested");
});
