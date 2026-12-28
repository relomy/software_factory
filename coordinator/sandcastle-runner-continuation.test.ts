// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";
import { PROVIDERS } from "./agent-phase-harness.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";
import {
  asString,
  CONTINUATION_PROMPT,
  committingTurn,
  continuationHarness,
  fixture,
  IMPLEMENTED,
  lastContinuationEvidenceCount,
  resumePrompt,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

test("a turn without a result block is resumed once, and the resumed turn's result and commit complete the phase", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "I will move on to the fixes next." }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
    },
  });
  try {
    const result = await harness.runner.run("implementation", harness.context);
    assert.deepEqual(result, {
      result: "implemented",
      head: harness.committed,
      summary: "Added the loader.",
    });
    const resumes = harness.calls.filter((call) => call.kind === "resume");
    assert.equal(resumes.length, 1);
    assert.equal(resumePrompt(harness, 0), CONTINUATION_PROMPT);
    assert.match(
      asString(asRecord(asRecord(resumes[0]?.resumeOptions).logging).path),
      /check-retention-test-implementation-1-continuation\.raw\.log$/,
    );
    assert.deepEqual(harness.continuations.at(-1), {
      kind: "missing",
      reason: "Agent output contained no <factory-result> block",
      evidence: [
        "evidence/check-retention-test/implementation-attempt-001-1.json",
        "evidence/check-retention-test/implementation-attempt-001-2.json",
      ],
    });
    // Each turn's returned run is its own evidence artifact.
    const returned = harness.evidence
      .filter(isRecord)
      .filter((item) => item.returned);
    assert.deepEqual(
      returned.map((item) => asRecord(item.returned).stdout),
      ["I will move on to the fixes next.", IMPLEMENTED],
    );
  } finally {
    await harness.cleanup();
  }
});

test("a commit from the first turn still counts when the resumed turn only reports the result", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return {
        stdout: "Committed; one more thing.",
        commits: [{ sha: committed }],
      };
    },
    resumed: () => ({ stdout: IMPLEMENTED }),
  });
  try {
    const result = await harness.runner.run("implementation", harness.context);
    assert.equal(asRecord(result).head, harness.committed);
  } finally {
    await harness.cleanup();
  }
});

test("a turn with no block is resumed with the unchanged prompt and its evidence says it is missing", async () => {
  const stdout = await fixture("issue-78-review-no-block.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.equal(resumePrompt(harness, 0), CONTINUATION_PROMPT);
    assert.equal(asRecord(harness.continuations[0]).kind, "missing");
    assert.deepEqual(asRecord(harness.evidence[0]).resultRead, {
      kind: "missing",
      error: "Agent output contained no <factory-result> block",
      blocks: [],
      source: "none",
    });
  } finally {
    await harness.cleanup();
  }
});

// The failure text depends on the provider: Codex's error reaches the caller as it is, Claude's is a fixed message.
for (const provider of PROVIDERS) {
  test(`${provider}: a resume that throws stays a failure for a present but invalid block too`, async () => {
    const stdout = await fixture("pr-90-review-extra-brace.txt");
    const harness = await continuationHarness({
      provider,
      first: () => ({ stdout }),
      resumed: () => {
        throw new Error("codex exited with code 1");
      },
    });
    try {
      await assert.rejects(
        harness.runner.run("implementation", harness.context),
        provider === "codex"
          ? /Resuming the model after a turn with no valid result failed: codex exited with code 1/
          : /Resuming the model after a turn with no valid result failed: Claude invocation failed/,
      );
    } finally {
      await harness.cleanup();
    }
  });
}

test("a resumed turn that still has no result fails the phase as before, keeps the model's commit and names both turns' evidence", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: "still no block", commits: [{ sha: committed }] };
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error: Error & { modelWork: { head: string } }) => {
        assert.match(error.message, /contained no <factory-result> block/);
        assert.match(
          error.message,
          /implementation-attempt-001-1\.json \(first turn\)/,
        );
        assert.match(
          error.message,
          /implementation-attempt-001-2\.json \(resumed turn\)/,
        );
        assert.equal(error.modelWork.head, harness.committed);
        return true;
      },
    );
    assert.equal(
      harness.calls.filter((call) => call.kind === "resume").length,
      1,
    );
    assert.equal(lastContinuationEvidenceCount(harness), 2);
  } finally {
    await harness.cleanup();
  }
});

test("a turn with a valid result is not resumed", async () => {
  const harness = await continuationHarness({
    first: ({ moveHead, committed }) => {
      moveHead();
      return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
    },
    resumed: () => assert.fail("a valid result must not be resumed"),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    assert.deepEqual(
      harness.calls.map((call) => call.kind),
      ["run"],
    );
    assert.deepEqual(harness.continuations, []);
  } finally {
    await harness.cleanup();
  }
});

for (const provider of PROVIDERS) {
  test(`${provider}: the model session is captured, one iteration is requested and the resumed turn shares the first turn's agent TMPDIR until the phase ends`, async () => {
    const harness = await continuationHarness({
      provider,
      first: () => ({ stdout: "no block" }),
      resumed: ({ moveHead, committed }) => {
        moveHead();
        return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
      },
    });
    try {
      await harness.runner.run("implementation", harness.context);
      // The selection production gives Review by default, or the Codex model the Codex fixtures use.
      const expected =
        provider === "codex"
          ? { provider: "codex", model: "gpt-6-luna" }
          : allowedModelSelection(DEFAULT_MODELS.review);
      const [run, resume] = harness.calls;
      assert.ok(run);
      assert.ok(resume);
      assert.ok(run.options);
      assert.equal(run.options.agent.captureSessions, true);
      assert.ok(run.options.agent.buildInteractiveArgs);
      assert.ok(
        run.options.agent.buildInteractiveArgs({}).includes(expected.model),
      );
      assert.equal(
        harness.evidence
          .filter(isRecord)
          .filter((item) => item.returnedState === "available").length,
        2,
      );
      for (const item of harness.evidence
        .filter(isRecord)
        .filter((candidateItem) => candidateItem.returnedState === "available"))
        assert.deepEqual(item.modelSelection, expected);
      assert.equal(run.options.maxIterations, 1);
      // Sandcastle replays the first turn's options, agent included, for the resume; only the prompt and logging change.
      assert.deepEqual(Object.keys(asRecord(resume.resumeOptions)), [
        "logging",
      ]);
      assert.ok(run.tempDirectoryExists);
      assert.ok(resume.tempDirectoryExists);
      assert.ok(run.options.agent.env?.TMPDIR);
      await assert.rejects(stat(run.options.agent.env.TMPDIR), {
        code: "ENOENT",
      });
    } finally {
      await harness.cleanup();
    }
  });
}

for (const provider of PROVIDERS) {
  test(`${provider}: a resumed turn that throws leaves evidence saying its session's commands and usage are unavailable`, async () => {
    const harness = await continuationHarness({
      provider,
      first: () => ({ stdout: "I will move on to the fixes next." }),
      resumed: () => {
        throw new Error(`${provider} exited with code 1`);
      },
    });
    try {
      await assert.rejects(
        harness.runner.run("implementation", harness.context),
        /Resuming the model after a turn with no valid result failed/,
      );
      assert.deepEqual(asRecord(harness.evidence.at(-1)).modelCommands, {
        commands: [],
        unavailable: true,
      });
    } finally {
      await harness.cleanup();
    }
  });
}
