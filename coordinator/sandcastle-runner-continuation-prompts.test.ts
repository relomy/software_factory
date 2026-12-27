// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readJson } from "../scripts/test-support/json-reader.ts";
import {
  BLOCK_PRESENT_PROMPT,
  block,
  CONTINUATION_PROMPT,
  continuationHarness,
  RESUMED_FOR,
  asString,
  resumePrompt,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";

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
      const continuation = asRecord(harness.continuations[0]);
      assert.match(resumePrompt(harness, 0), BLOCK_PRESENT_PROMPT);
      assert.ok(
        resumePrompt(harness, 0).includes(asString(continuation.reason)),
      );
      assert.equal(continuation.kind, "invalid");
      prompts.push(resumePrompt(harness, 0));
    } finally {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await harness.cleanup();
    }
  }
  // Each of the three cases, and a non-array, differs from the others and from the missing-block prompt.
  assert.equal(new Set(prompts).size, 5);
});

const phases: ("implementation" | "correction")[] = [
  "implementation",
  "correction",
];
for (const phase of phases) {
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
        const continuation = asRecord(harness.continuations[0]);
        assert.equal(continuation.kind, "invalid", json);
        assert.equal(
          continuation.reason,
          `${phase} phase must return a structured object`,
          json,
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
  `<factory-result>{"result":"implemented","summary":"report"}</summary></factory-result>`,
  `<factory-result>{"result":"${"private-marker".repeat(2000)}"}</factory-result>`,
  `<factory-result>private-marker</factory-result>`,
]) {
  test(
    "invalid result feedback is bounded, actionable and excludes arbitrary output: " +
      malformed.slice(0, 60),
    async () => {
      const corrected = {
        result: "implemented",
        summary: "original report",
        prTitle: "fix: retain title",
        prSummary: "original summary\n\n```text\nsave\n```",
        prEvidence: "original evidence",
        prMergeDanger: "original danger",
      };
      const stdout = `<factory-result>${JSON.stringify(corrected)}</factory-result>`;
      const harness = await continuationHarness({
        first: () => ({ stdout: malformed }),
        resumed: ({ moveHead, committed }) => {
          moveHead();
          return { stdout, commits: [{ sha: committed }] };
        },
      });
      try {
        const result = await harness.runner.run(
          "implementation",
          harness.context,
        );
        const read = asRecord(result);
        assert.equal(read.summary, corrected.summary);
        assert.equal(read.prTitle, corrected.prTitle);
        assert.equal(read.prSummary, corrected.prSummary);
        const prompt = resumePrompt(harness, 0);
        assert.equal(resumePrompts(harness).length, 1);
        assert.ok(prompt.length < 2400);
        assert.doesNotMatch(prompt, /private-marker/);
        assert.match(prompt, /"report" member/u);
        assert.match(prompt, /Do not repeat/);
        assert.match(prompt, /pr\* fields/);
        const example = prompt.slice(prompt.lastIndexOf('{"report":'));
        assert.equal(
          asRecord(asRecord(readJson(example)).report).result,
          "reviewed",
        );
        const [first, second] = harness.evidence.map(asRecord);
        assert.equal(asRecord(first?.returned).stdout, malformed);
        assert.equal(asRecord(second?.returned).stdout, stdout);
        assert.equal(asRecord(first?.resultRead).kind, "invalid");
      } finally {
        await harness.cleanup();
      }
    },
  );
}
