// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { InvalidResultError } from "./invalid-result-error.mjs";
import { agentPhaseHarness } from "./agent-phase-harness.mjs";
import { committedModelHarness } from "./sandcastle-runner-turn-fixtures.mjs";

test("implementation passes summary, choices and blocker through, and a question may follow edits", async () => {
  const edited = "9".repeat(40);
  const narrative = {
    summary: "Did it",
    choices: ["chose A"],
    blocker: "needs B",
  };
  const reply = (result) => async () => ({
    stdout: `<factory-result>${JSON.stringify(result)}</factory-result>`,
    commits: [{ sha: edited }],
    iterations: [{}],
  });

  let harness = await agentPhaseHarness(
    reply({ result: "implemented", ...narrative })
  );
  try {
    const original = harness.runner.readHead;
    let reads = 0;
    harness.runner.readHead = async () => (reads++ === 0 ? original() : edited);
    assert.deepEqual(
      await harness.runner.run("implementation", harness.context),
      { result: "implemented", head: edited, ...narrative }
    );
  } finally {
    await harness.cleanup();
  }

  harness = await agentPhaseHarness(
    reply({ result: "question", questions: ["which?"], ...narrative })
  );
  try {
    const original = harness.runner.readHead;
    let reads = 0;
    harness.runner.readHead = async () => (reads++ === 0 ? original() : edited);
    assert.deepEqual(
      await harness.runner.run("implementation", harness.context),
      {
        result: "question",
        questions: ["which?"],
        head: edited,
        ...narrative,
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("a question after uncommitted edits is a blocked result carrying a diff summary, not an error", async () => {
  const harness = await agentPhaseHarness(async () => ({
    stdout:
      '<factory-result>{"result":"question","questions":["Which tree?"],"blocker":"Unsure","summary":"Partial"}</factory-result>',
    commits: [],
    iterations: [{}],
  }));
  const baseProbe = harness.state.probeResult;
  harness.state.probeResult = (command) =>
    command === "git diff --stat HEAD"
      ? {
          exitCode: 0,
          stdout:
            " lib/a.py | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)\n",
          stderr: "",
        }
      : baseProbe(command);
  try {
    let calls = 0;
    harness.runner.readWorkingTreeStatus = async () =>
      calls++ === 0 ? "" : " M lib/a.py\n?? lib/new.py";
    const result = await harness.runner.run("implementation", harness.context);
    assert.equal(result.result, "question");
    assert.deepEqual(result.questions, ["Which tree?"]);
    assert.equal(result.blocker, "Unsure");
    assert.match(result.diffSummary, /lib\/a\.py \| 4/);
    assert.match(result.diffSummary, /\?\? lib\/new\.py/);
  } finally {
    await harness.cleanup();
  }
});

test("a failure after the model committed, other than the source git guard, keeps its summary and the head", async () => {
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout:
      '<factory-result>{"result":"implemented","summary":"Added the loader."}</factory-result>',
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  harness.runner.readWorkingTreeStatus = async () =>
    harness.modelHasRun ? " M loader.mjs" : "";
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.match(error.message, /left uncommitted changes/);
        assert.equal(error.sourceGitChanges, undefined);
        assert.equal(error.modelWork.head, harness.committed);
        assert.equal(error.modelWork.summary, "Added the loader.");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("a phase whose model run throws after the head moved keeps the head", async () => {
  const harness = await committedModelHarness(async () => {
    throw new Error("idle timeout");
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error.message === "idle timeout" &&
        error.modelWork.head === harness.committed
    );
  } finally {
    await harness.cleanup();
  }
});

test("a parse failure with an unmoved head records no model work but keeps the raw block", async () => {
  const harness = await agentPhaseHarness(async () => ({
    stdout: '<factory-result>{"result":"question"}</summary></factory-result>',
    commits: [],
    iterations: [{}],
  }));
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) =>
        error instanceof InvalidResultError &&
        /did not contain valid JSON/.test(error.message) &&
        error.modelWork === undefined &&
        error.head === undefined &&
        error.blocks.length === 1 &&
        error.blocks[0] === '{"result":"question"}</summary>'
    );
  } finally {
    await harness.cleanup();
  }
});

test("a result with several blocks says how many, and names the raw-output evidence", async () => {
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout:
      '<factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result><factory-result>{"result":"question","questions":["Which behavior?"]}</factory-result>',
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof InvalidResultError);
        assert.equal(error.blocks.length, 2);
        assert.match(
          error.message,
          /contained 2 <factory-result> blocks, expected one/
        );
        assert.ok(error.message.includes(harness.evidencePath));
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});
