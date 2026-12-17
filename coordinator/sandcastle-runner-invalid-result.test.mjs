// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { InvalidResultError } from "./invalid-result-error.ts";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import {
  block,
  committedModelHarness,
  committingTurn,
  continuationHarness,
  fixture,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

test("a result still invalid after the resume rejects with the typed error carrying git's head, the raw blocks, both errors and both evidence paths", async () => {
  const [turn1, resumed] = await Promise.all([
    fixture("issue-37-review-turn1.txt"),
    fixture("issue-37-review-resumed.txt"),
  ]);
  const harness = await continuationHarness({
    first: () => ({ stdout: turn1 }),
    resumed: committingTurn(resumed),
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.phase, "implementation");
        assert.equal(error.kind, "invalid");
        assert.match(
          error.resultError,
          /^Unexpected non-whitespace character after JSON at position 3015/,
        );
        assert.deepEqual(
          error.blocks,
          [
            ...resumed.matchAll(
              /<factory-result>([\s\S]*?)<\/factory-result>/gu,
            ),
          ].map((match) => match[1]),
        );
        assert.equal(error.turns.length, 2);
        assert.match(error.turns[0].error, /position 3308/);
        assert.match(error.turns[1].error, /position 3015/);
        assert.equal(error.turns[0].blocks[0].includes("</summary>"), true);
        assert.deepEqual(
          error.turns.map((turn) => turn.evidence.absolutePath),
          [
            "/state/evidence/check-retention-test/implementation-attempt-001-1.json",
            "/state/evidence/check-retention-test/implementation-attempt-001-2.json",
          ],
        );
        // Head and commits come from git and the recorded commits, never from the damaged text.
        assert.equal(error.head, harness.committed);
        assert.deepEqual(error.commits, [{ sha: harness.committed }]);
        assert.deepEqual(error.modelWork, { head: harness.committed });
        // The message still names both evidence files, so a phase the engine does not map reads as before.
        assert.match(error.message, /did not contain valid JSON/);
        assert.match(error.message, /implementation-attempt-001-1\.json/);
        assert.match(error.message, /implementation-attempt-001-2\.json/);
        return true;
      },
    );
    assert.equal(resumePrompts(harness).length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("a result still invalid after the resume with no commit carries no head, and keeps the raw blocks", async () => {
  const turn1 = await fixture("issue-37-review-turn1.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout: turn1 }),
    resumed: () => ({
      stdout:
        '<factory-result>{"result":"question","questions":["Which behavior?"]}}</factory-result>',
    }),
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.head, undefined);
        assert.deepEqual(error.commits, []);
        assert.equal(error.modelWork, undefined);
        assert.deepEqual(error.blocks, [
          '{"result":"question","questions":["Which behavior?"]}}',
        ]);
        return true;
      },
    );
  } finally {
    await harness.cleanup();
  }
});

test("a missing block after the resume still rejects as a plain failure, even when the first turn was invalid", async () => {
  const turn1 = await fixture("issue-37-review-turn1.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout: turn1 }),
    resumed: () => ({ stdout: "gave up" }),
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.equal(error instanceof InvalidResultError, false);
        assert.match(error.message, /contained no <factory-result> block/);
        return true;
      },
    );
  } finally {
    await harness.cleanup();
  }
});

test("a result block that is absent names the raw-output evidence too, and keeps the model's commit", async () => {
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout: "no result block",
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /contained no <factory-result> block/);
        assert.ok(error.message.includes(harness.evidencePath));
        assert.equal(error.modelWork.head, harness.committed);
        return true;
      },
    );
  } finally {
    await harness.cleanup();
  }
});

// Documented exception to "every invalid block is resumed once" (#100): with no session id Sandcastle returns no
// `resume`, so there is nothing to continue, and the invalid turn goes straight to the typed error.
test("an invalid result from a turn with no resume function is not resumed and rejects with the typed error of that one turn", async () => {
  const harness = await agentPhaseHarness(async () => ({
    stdout: '<factory-result>{"result":"implemented"</factory-result>',
    commits: [],
    iterations: [{}],
  }));
  const continuations = [];
  harness.context.recordContinuation = async (continuation) =>
    continuations.push(continuation);
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.kind, "invalid");
        assert.equal(error.turns.length, 1);
        assert.deepEqual(error.blocks, ['{"result":"implemented"']);
        return true;
      },
    );
    assert.deepEqual(continuations, []);
  } finally {
    await harness.cleanup();
  }
});

test("a review that declines a required finding is resumed with the rule, and still invalid after it rejects as an invalid review", async () => {
  const declined = block(
    JSON.stringify({
      result: "reviewed",
      summary: "Done",
      details: "Done",
      findings: [
        {
          axis: "spec",
          title: "Dedup is missing",
          path: "src/a.ts",
          line: 12,
          body: "Two identical requests create two comments.",
          severity: "required",
          disposition: "declined",
          reason: "Not worth it",
        },
      ],
      criteria: [],
    }),
  );
  const harness = await continuationHarness({
    first: () => ({ stdout: declined }),
    resumed: committingTurn(declined),
  });
  try {
    await assert.rejects(
      harness.runner.run("review", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.phase, "review");
        assert.match(
          error.resultError,
          /is required, so it cannot be declined/,
        );
        assert.equal(error.head, harness.committed);
        return true;
      },
    );
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.match(resumes[0].prompt, /is required, so it cannot be declined/);
  } finally {
    await harness.cleanup();
  }
});
