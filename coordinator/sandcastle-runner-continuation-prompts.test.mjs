// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  BLOCK_PRESENT_PROMPT,
  block,
  CONTINUATION_PROMPT,
  continuationHarness,
  RESUMED_FOR,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

test("synthetic: a review block with result approved is invalid, resumed once, and the validation message is in the prompt and the continuation reason", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: block('{"result":"approved"}') }),
    resumed: RESUMED_FOR.review,
  });
  try {
    const result = await harness.runner.run("review", harness.context);
    assert.equal(result.result, "reviewed");
    const resumes = resumePrompts(harness);
    assert.equal(resumes.length, 1);
    assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
    assert.ok(resumes[0].prompt.includes("Unsupported phase result"));
    assert.equal(harness.continuations[0].kind, "invalid");
    assert.equal(
      harness.continuations[0].reason,
      "Unsupported review result: approved"
    );
    assert.equal(harness.evidence[0].resultRead.kind, "invalid");
  } finally {
    await harness.cleanup();
  }
});

test("synthetic: a question block without questions, with an empty array and with an empty string is each invalid, resumed once with its own message", async () => {
  const prompts = [CONTINUATION_PROMPT];
  for (const questions of [
    "",
    ',"questions":[]',
    ',"questions":[""]',
    ',"questions":"Which one?"',
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const harness = await continuationHarness({
      first: () => ({ stdout: block(`{"result":"question"${questions}}`) }),
      resumed: RESUMED_FOR.implementation,
    });
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await harness.runner.run("implementation", harness.context);
      const resumes = resumePrompts(harness);
      assert.equal(resumes.length, 1);
      assert.match(resumes[0].prompt, BLOCK_PRESENT_PROMPT);
      assert.ok(resumes[0].prompt.includes(harness.continuations[0].reason));
      assert.equal(harness.continuations[0].kind, "invalid");
      prompts.push(resumes[0].prompt);
    } finally {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await harness.cleanup();
    }
  }
  // Each of the three cases, and a non-array, differs from the others and from the missing-block prompt.
  assert.equal(new Set(prompts).size, 5);
});

for (const phase of ["implementation", "review", "correction"]) {
  test(`synthetic: non-object JSON ([], "x", null) is invalid for the ${phase} phase and resumed once each`, async () => {
    for (const json of ["[]", '"x"', "null"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const harness = await continuationHarness({
        first: () => ({ stdout: block(json) }),
        resumed: RESUMED_FOR[phase],
      });
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await harness.runner.run(phase, harness.context);
        assert.equal(resumePrompts(harness).length, 1, json);
        assert.equal(harness.continuations[0].kind, "invalid", json);
        assert.equal(
          harness.continuations[0].reason,
          `${phase} phase must return a structured object`,
          json
        );
      } finally {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await harness.cleanup();
      }
    }
  });

  test(`a ${phase} block that parses and fits the shape is not resumed`, async () => {
    const harness = await continuationHarness({
      first: (turn) => ({
        ...RESUMED_FOR[phase](turn),
      }),
      resumed: () => assert.fail("must not be resumed"),
    });
    try {
      await harness.runner.run(phase, harness.context);
      assert.equal(resumePrompts(harness).length, 0);
      assert.equal(harness.continuations.length, 0);
    } finally {
      await harness.cleanup();
    }
  });
}

for (const malformed of [
  `<factory-result>{"result":"reviewed","summary":"report"}</summary></factory-result>`,
  `<factory-result>{"result":"${"private-marker".repeat(2000)}"}</factory-result>`,
  `<factory-result>private-marker</factory-result>`,
]) {
  test(
    "invalid result feedback is bounded, actionable and excludes arbitrary output: " +
      malformed.slice(0, 60),
    async () => {
      const corrected = {
        result: "reviewed",
        summary: "original report",
        prTitle: "fix: retain title",
        prSummary: "original summary",
        prEvidence: "original evidence",
        prMergeDanger: "original danger",
      };
      const stdout = `<factory-result>${JSON.stringify(corrected)}</factory-result>`;
      const harness = await continuationHarness({
        first: () => ({ stdout: malformed }),
        resumed: () => ({ stdout }),
      });
      try {
        const result = await harness.runner.run("review", harness.context);
        assert.equal(result.summary, corrected.summary);
        assert.equal("prTitle" in result, false);
        assert.equal(result.prSummary, corrected.prSummary);
        const [resume] = resumePrompts(harness);
        assert.equal(resumePrompts(harness).length, 1);
        assert.ok(resume.prompt.length < 2400);
        assert.doesNotMatch(resume.prompt, /private-marker/);
        assert.match(resume.prompt, /JSON.stringify/);
        assert.match(
          resume.prompt,
          /JSON string keys for summary and details/u
        );
        assert.match(resume.prompt, /Do not repeat/);
        assert.match(resume.prompt, /pr\* fields/);
        assert.doesNotMatch(resume.prompt, /prTitle/);
        const example = resume.prompt.slice(
          resume.prompt.lastIndexOf("<factory-result>") +
            "<factory-result>".length,
          resume.prompt.lastIndexOf("</factory-result>")
        );
        assert.equal(JSON.parse(example).result, "reviewed");
        assert.equal(harness.evidence[0].returned.stdout, malformed);
        assert.equal(harness.evidence[1].returned.stdout, stdout);
        assert.equal(harness.evidence[0].resultRead.kind, "invalid");
      } finally {
        await harness.cleanup();
      }
    }
  );
}
