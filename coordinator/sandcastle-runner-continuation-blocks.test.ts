// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  BLOCK_PRESENT_PROMPT,
  committingTurn,
  continuationHarness,
  fixture,
  IMPLEMENTED,
  asString,
  resumePrompt,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";

for (const [label, stdout, error] of [
  [
    "a result block with trailing text",
    '<factory-result>{"result":"implemented"}</summary></factory-result>',
    "Unexpected non-whitespace character after JSON at position 24",
  ],
  [
    "several result blocks",
    `${IMPLEMENTED}${IMPLEMENTED}`,
    "Agent output contained 2 <factory-result> blocks, expected one",
  ],
  [
    "a malformed result block followed by a valid one",
    `<factory-result>{"result":"implemented"</factory-result>${IMPLEMENTED}`,
    "Agent output contained 2 <factory-result> blocks, expected one",
  ],
]) {
  test(`${label} is resumed once with a prompt that quotes the error, and the error is the continuation reason`, async () => {
    const harness = await continuationHarness({
      first: () => ({ stdout }),
      resumed: ({ moveHead, committed }) => {
        moveHead();
        return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
      },
    });
    try {
      const result = await harness.runner.run(
        "implementation",
        harness.context,
      );
      assert.equal(asRecord(result).result, "implemented");
      const resumes = resumePrompts(harness);
      assert.equal(resumes.length, 1);
      assert.match(resumePrompt(harness, 0), BLOCK_PRESENT_PROMPT);
      assert.ok(resumePrompt(harness, 0).includes(asString(error)));
      assert.doesNotMatch(resumePrompt(harness, 0), /You ended without/);
      assert.equal(asRecord(harness.continuations[0]).kind, "invalid");
      // Newer Node versions append " (line 1 column N)" to the parse message.
      for (const continuation of [
        harness.continuations[0],
        harness.continuations.at(-1),
      ]) {
        const reason = asString(asRecord(continuation).reason);
        assert.ok(reason.startsWith(asString(error)), reason);
      }
    } finally {
      await harness.cleanup();
    }
  });
}

test("issue 37's review turn (stray </summary>) is resumed once, and the prompt carries the parse error", async () => {
  const stdout = await fixture("issue-37-review-turn1.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.match(
      resumePrompt(harness, 0),
      /Unexpected non-whitespace character after JSON at position 3308/,
    );
    assert.match(resumePrompt(harness, 0), BLOCK_PRESENT_PROMPT);
    assert.doesNotMatch(resumePrompt(harness, 0), /You ended without/);
  } finally {
    await harness.cleanup();
  }
});

test("the first turn's evidence records the error text, the kind and the raw text of every block found", async () => {
  const stdout = await fixture("pr-75-review-stray-summary.txt");
  const harness = await continuationHarness({
    first: () => ({ stdout }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const [firstTurn, resumedTurn] = harness.evidence;
    const { error, ...rest } = asRecord(asRecord(firstTurn).resultRead);
    assert.match(
      asString(error),
      /^Unexpected non-whitespace character after JSON at position 2400/,
    );
    assert.deepEqual(rest, {
      kind: "invalid",
      blocks: [
        stdout.match(/<factory-result>([\s\S]*?)<\/factory-result>/)?.[1],
      ],
      source: "block",
    });
    assert.deepEqual(asRecord(resumedTurn).resultRead, {
      kind: "valid",
      blocks: ['{"result":"implemented","summary":"Added the loader."}'],
      source: "block",
    });
  } finally {
    await harness.cleanup();
  }
});

test("several blocks are recorded as invalid in the evidence, with the count and every block", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: `${IMPLEMENTED}${IMPLEMENTED}` }),
    resumed: committingTurn(IMPLEMENTED),
  });
  try {
    await harness.runner.run("implementation", harness.context);
    const { kind, error, blocks } = asRecord(
      asRecord(harness.evidence[0]).resultRead,
    );
    assert.equal(kind, "invalid");
    assert.equal(
      error,
      "Agent output contained 2 <factory-result> blocks, expected one",
    );
    assert.ok(Array.isArray(blocks));
    assert.equal(blocks.length, 2);
  } finally {
    await harness.cleanup();
  }
});
