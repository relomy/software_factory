// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { createIssueReporter } from "./report.mjs";
import { task } from "./sandcastle-runner-fixtures.mjs";
import {
  committedModelHarness,
  CONTINUATION_PROMPT,
  continuationHarness,
  fixture,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.mjs";

// The whole chain an operator depends on: the real runner throws after the model ran with a moved head, the engine
// saves that in its state, and the ended-run report says the reviewer's commit is followed by its unusable result.
test("a review whose result is unreadable after the model committed ends needs-human and reaches the saved state and the report", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-e2e-state-"));
  const harness = await committedModelHarness(async (_options, committed) => ({
    stdout: '<factory-result>{"result":"approved"}</summary></factory-result>',
    commits: [{ sha: committed }],
    iterations: [{}],
  }));
  const startHead = await harness.runner.readHead();
  const comments = [];
  const client = {
    listComments: async () => comments,
    createComment: async (_issue, body) => {
      comments.push({ id: comments.length + 1, body });
      return comments.at(-1);
    },
  };
  const phaseRunner = {
    async run(phase, context) {
      if (phase === "implementation")
        return {
          result: "implemented",
          head: startHead,
          summary: "Added the loader.",
        };
      if (phase === "checks") return { result: "passed" };
      return harness.runner.run(phase, context);
    },
  };
  try {
    const ended = await runTask(task, phaseRunner, stateDirectory, {
      coordinatorIdentity: {
        commit: "a".repeat(40),
        dirty: false,
        dirtyDigest: null,
      },
      executionConfig: {
        runner: "sandcastle",
        model: "gpt-6-luna",
        branch: "factory/issue-44",
        checkCommands: [],
      },
      report: {
        repo: "owner/repo",
        issue: 7,
        reporter: createIssueReporter({
          credential: "scoped-test-credential",
          client,
        }),
      },
    });
    assert.equal(ended.status, "needs-human");
    assert.equal(ended.reasonKind, "invalid-result");
    assert.equal(ended.currentHead, harness.committed);
    const saved = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8")
    );
    assert.equal(
      saved.history.find((entry) => entry.phase === "review").modelWork.head,
      harness.committed
    );
    assert.match(
      comments.at(-1).body,
      new RegExp(
        `- Reviewer commit: ${harness.committed} \\(its result report was then unusable\\)`
      )
    );
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("issue 78's review with no block, resumed with still no block, fails the review phase at the engine seam", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-no-block-"));
  const interim = await fixture("issue-78-review-no-block.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout: interim }),
    resumed: () => ({ stdout: "Still working on it." }),
  });
  const startHead = await harness.runner.readHead();
  const phaseRunner = {
    async run(phase, context) {
      if (phase === "implementation")
        return {
          result: "implemented",
          head: startHead,
          summary: "Added the loader.",
        };
      if (phase === "checks") return { result: "passed" };
      return harness.runner.run(phase, context);
    },
  };
  try {
    await assert.rejects(
      runTask(task, phaseRunner, stateDirectory, {
        coordinatorIdentity: {
          commit: "a".repeat(40),
          dirty: false,
          dirtyDigest: null,
        },
        executionConfig: {
          runner: "sandcastle",
          model: "gpt-6-luna",
          branch: "factory/issue-78",
          checkCommands: [],
        },
      }),
      /contained no <factory-result> block/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.equal(saved.failedPhase, "review");
    const review = saved.history.find((entry) => entry.phase === "review");
    assert.equal(review.status, "failed");
    assert.equal(review.continuation.kind, "missing");
    assert.equal(
      harness.calls.filter((call) => call.kind === "resume").length,
      1
    );
    assert.equal(resumePrompts(harness)[0].prompt, CONTINUATION_PROMPT);
  } finally {
    await harness.cleanup();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
