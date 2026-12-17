// A review result without its audit, or without red evidence for an added test file, goes back to the model once in the
// same session through the extra correction turn; what is still missing after it is accepted (flagged later). Fake turns.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { auditRepairPrompt } from "./review-audit.ts";
import {
  block,
  continuationHarness,
  resumePrompts,
} from "./sandcastle-runner-turn-fixtures.ts";

const AUDIT = {
  commandsRun: [],
  red: [
    {
      testFile: "a.test.ts",
      command: "node --test a.test.ts",
      output: "1 failed",
    },
  ],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun: [],
};
const reviewed = (extra: Record<string, unknown>) =>
  block(JSON.stringify({ result: "reviewed", summary: "s", ...extra }));

async function run(first: string, resumed: string, files = ["a.test.ts"]) {
  const harness = await continuationHarness({
    first: () => ({ stdout: first }),
    resumed: () => ({ stdout: resumed }),
  });
  harness.context.extraCorrection = (output) => {
    const prompt = auditRepairPrompt(output, files);
    return prompt ? { prompt } : undefined;
  };
  try {
    const result = (await harness.runner.run(
      "review",
      harness.context as never,
    )) as Record<string, unknown>;
    return { result, prompts: resumePrompts(harness).map((c) => c.prompt) };
  } finally {
    await harness.cleanup();
  }
}

test("a result without an audit triggers one repair naming the gap", async () => {
  const { result, prompts } = await run(
    reviewed({}),
    reviewed({ summary: "fixed", audit: AUDIT }),
  );
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /`audit` member is missing/);
  assert.equal(result.summary, "fixed");
});

test("an added test file with neither row triggers one repair", async () => {
  const { prompts } = await run(
    reviewed({ audit: { ...AUDIT, red: [] } }),
    reviewed({ audit: AUDIT }),
  );
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /added test file a\.test\.ts/);
});

test("a result still lacking it after the repair is accepted", async () => {
  const { result, prompts } = await run(
    reviewed({}),
    reviewed({ summary: "still none" }),
  );
  assert.equal(prompts.length, 1);
  assert.equal(result.summary, "still none");
});

test("a result that has the evidence triggers no repair", async () => {
  const { prompts } = await run(reviewed({ audit: AUDIT }), reviewed({}));
  assert.deepEqual(prompts, []);
});
