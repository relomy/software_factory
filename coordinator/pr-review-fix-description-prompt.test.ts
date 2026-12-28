// The pull request review's fix prompt that offers the description (ADR 0019, #1499): it names the implement run's three
// description fields and takes the template. Its shared rules are compared in pr-review-prompt-text.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { prReviewFollowUp } from "./prompts.ts";

test("the pr review fix prompt that offers the description names its fields and fills the template", async () => {
  const text = await prReviewFollowUp("pr-review-fix-description", {
    confirmedFindings: "1. x",
    values: { prTemplate: "THE TEMPLATE" },
  });
  for (const field of ["prSummary", "prEvidence", "prMergeDanger"])
    assert.ok(text.includes(`\`${field}\``), field);
  assert.match(text, /THE TEMPLATE/u);
  assert.doesNotMatch(text, /\{\{/u);
});
