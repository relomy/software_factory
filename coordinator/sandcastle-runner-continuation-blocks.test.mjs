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
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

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
      assert.equal(result.result, "implemented");
      const resumes = resumePrompts(harness);
      assert.equal(resumes.length, 1);
      assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
      assert.ok(resumes[0].prompt.includes(error));
      assert.doesNotMatch(resumes[0].prompt, /You ended without/);
      assert.equal(harness.continuations[0].kind, "invalid");
      // Newer Node versions append " (line 1 column N)" to the parse message.
      for (const { reason } of [
        harness.continuations[0],
        harness.continuations.at(-1),
      ])
        assert.ok(reason.startsWith(error), reason);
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
      resumes[0].prompt,
      /Unexpected non-whitespace character after JSON at position 3308/,
    );
    assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
    assert.doesNotMatch(resumes[0].prompt, /You ended without/);
  } finally {
    await harness.cleanup();
  }
});

test("the extra-brace review turn of --review-pr 90 is resumed, the recovered turn's result is returned, and both prompt and reason carry the parse error", async () => {
  const [first, recovered] = await Promise.all([
    fixture("pr-90-review-extra-brace.txt"),
    fixture("pr-90-review-recovered.txt"),
  ]);
  const harness = await continuationHarness({
    first: () => ({ stdout: first }),
    resumed: () => ({ stdout: recovered }),
  });
  try {
    const result = await harness.runner.run("review", harness.context);
    assert.equal(result.result, "reviewed");
    assert.match(result.summary, /^Spec\n- D2: Writers and no-writers/);
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    const position2674 =
      /Unexpected non-whitespace character after JSON at position 2674/;
    assert.match(resumes[0].prompt, position2674);
    assert.match(harness.continuations[0].reason, position2674);
    assert.match(harness.continuations.at(-1).reason, position2674);
  } finally {
    await harness.cleanup();
  }
});

test("a closing tag quoted inside a JSON string does not end the block, so the review reads as one valid result with no resume", async () => {
  const stdout = await fixture("issue-40-review-quoted-closing-tag.txt");
  const harness = await continuationHarness({ first: () => ({ stdout }) });
  try {
    const result = await harness.runner.run("review", harness.context);
    assert.equal(result.result, "reviewed");
    assert.match(result.summary, /completionSignal: "<\/factory-result>"/);
    assert.equal(resumePrompts(harness).length, 0);
    assert.equal(harness.evidence[0].resultRead.blocks.length, 1);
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
    const { error, ...rest } = firstTurn.resultRead;
    assert.match(
      error,
      /^Unexpected non-whitespace character after JSON at position 2400/,
    );
    assert.deepEqual(rest, {
      kind: "invalid",
      blocks: [stdout.match(/<factory-result>([\s\S]*?)<\/factory-result>/)[1]],
    });
    assert.deepEqual(resumedTurn.resultRead, {
      kind: "valid",
      blocks: ['{"result":"implemented","summary":"Added the loader."}'],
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
    const { kind, error, blocks } = harness.evidence[0].resultRead;
    assert.equal(kind, "invalid");
    assert.equal(
      error,
      "Agent output contained 2 <factory-result> blocks, expected one",
    );
    assert.equal(blocks.length, 2);
  } finally {
    await harness.cleanup();
  }
});
