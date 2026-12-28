// The review fix prompts are filled by `prReviewFollowUp`: each names the configured checks it is given.
import assert from "node:assert/strict";
import test from "node:test";
import { prReviewFollowUp } from "./prompts.ts";

const values = { confirmedFindings: "1. x", checks: ["npm run check"] };

for (const name of [
  "implement-review-fix",
  "pr-review-fix",
  "pr-review-fix-description",
] as const)
  test(`the ${name} prompt is filled with the configured checks`, async () => {
    const text = await prReviewFollowUp(name, values);
    assert.ok(text.includes("\n- npm run check"));
    assert.doesNotMatch(text, /\{\{checks\}\}/u);
  });
