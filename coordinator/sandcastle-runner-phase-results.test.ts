// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { InvalidResultError } from "./invalid-result-error.ts";
import { agentPhaseHarness, PROVIDERS } from "./agent-phase-harness.ts";
import {
  asString,
  committedModelHarness,
} from "./sandcastle-runner-turn-fixtures.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";

test("implementation passes summary, choices and blocker through, and a question may follow edits", async () => {
  const edited = "9".repeat(40);
  const narrative = {
    summary: "Did it",
    choices: ["chose A"],
    blocker: "needs B",
  };
  // The model commits `edited`, so the task branch head reads as moved once it has run.
  const reply = (result: Record<string, unknown>) => async () => {
    harness.sandbox.head = edited;
    return {
      stdout: `<factory-result>${JSON.stringify(result)}</factory-result>`,
      commits: [{ sha: edited }],
      iterations: [{}],
    };
  };

  let harness = await agentPhaseHarness(
    reply({ result: "implemented", ...narrative }),
  );
  try {
    assert.deepEqual(
      await harness.runner.run("implementation", harness.context),
      { result: "implemented", head: edited, ...narrative },
    );
  } finally {
    await harness.cleanup();
  }

  harness = await agentPhaseHarness(
    reply({ result: "question", questions: ["which?"], ...narrative }),
  );
  try {
    assert.deepEqual(
      await harness.runner.run("implementation", harness.context),
      {
        result: "question",
        questions: ["which?"],
        head: edited,
        ...narrative,
      },
    );
  } finally {
    await harness.cleanup();
  }
});

test("a question after uncommitted edits is a blocked result carrying a diff summary, not an error", async () => {
  // The model leaves uncommitted edits in the task worktree.
  const harness = await agentPhaseHarness(async () => {
    harness.sandbox.status = " M lib/a.py\n?? lib/new.py";
    return {
      stdout:
        '<factory-result>{"result":"question","questions":["Which tree?"],"blocker":"Unsure","summary":"Partial"}</factory-result>',
      commits: [],
      iterations: [{}],
    };
  });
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
    const result = await harness.runner.run("implementation", harness.context);
    const read = asRecord(result);
    assert.equal(read.result, "question");
    assert.deepEqual(read.questions, ["Which tree?"]);
    assert.equal(read.blocker, "Unsure");
    assert.match(asString(read.diffSummary), /lib\/a\.py \| 4/);
    assert.match(asString(read.diffSummary), /\?\? lib\/new\.py/);
  } finally {
    await harness.cleanup();
  }
});

test("a failure after the model committed, other than the source git guard, keeps its summary and the head", async () => {
  // The model commits and also leaves an uncommitted edit.
  const harness = await committedModelHarness(async (_options, committed) => {
    harness.sandbox.status = " M loader.mjs";
    return {
      stdout:
        '<factory-result>{"result":"implemented","summary":"Added the loader."}</factory-result>',
      commits: [{ sha: committed }],
      iterations: [{}],
    };
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error) => {
        assert.ok(error instanceof Error);
        const failure = asRecord(error);
        const modelWork = asRecord(failure.modelWork);
        assert.match(error.message, /left uncommitted changes/);
        assert.equal(failure.sourceGitChanges, undefined);
        assert.equal(modelWork.head, harness.committed);
        assert.equal(modelWork.summary, "Added the loader.");
        return true;
      },
    );
  } finally {
    await harness.cleanup();
  }
});

// The failure text depends on the provider: Codex's error reaches the caller as it is, Claude's is a fixed message.
for (const provider of PROVIDERS) {
  test(`${provider}: a phase whose model run throws after the head moved keeps the head`, async () => {
    const harness = await committedModelHarness(
      async () => {
        throw new Error("idle timeout");
      },
      { provider },
    );
    try {
      await assert.rejects(
        harness.runner.run("implementation", harness.context),
        (error) => {
          assert.ok(error instanceof Error);
          assert.match(
            error.message,
            provider === "codex"
              ? /^idle timeout$/
              : /^Claude invocation failed/,
          );
          assert.equal(
            asRecord(asRecord(error).modelWork).head,
            harness.committed,
          );
          return true;
        },
      );
    } finally {
      await harness.cleanup();
    }
  });
}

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
        asRecord(error).modelWork === undefined &&
        error.head === undefined &&
        error.blocks.length === 1 &&
        error.blocks[0] === '{"result":"question"}</summary>',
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
          /contained 2 <factory-result> blocks, expected one/,
        );
        assert.ok(error.message.includes(harness.evidencePath));
        return true;
      },
    );
  } finally {
    await harness.cleanup();
  }
});
