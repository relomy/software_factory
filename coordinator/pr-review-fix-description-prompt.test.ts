// The pull request review's fix prompt that offers the description (ADR 0019, #1499): it keeps the plain fix prompt's
// procedure and proof rules, and adds the implement run's three description fields.
import assert from "node:assert/strict";
import test from "node:test";
import { prReviewFollowUp } from "./prompts.ts";

test("the pr review fix prompt that offers the description keeps the procedure and proof rules, and fills the template", async () => {
  const text = await prReviewFollowUp("pr-review-fix-description", {
    confirmedFindings: "1. x",
    values: { prTemplate: "THE TEMPLATE" },
  });
  assert.match(
    text,
    /If the repository documents a procedure for this kind of change, follow that procedure instead\. After your last fix, run again any proof command whose result the pull request description quotes\./u,
  );
  assert.match(
    text,
    /A proof that already failed before your first fix was broken by none of them: undo nothing\./u,
  );
  assert.match(
    text,
    /correct the quoted result with `prSummary`, `prEvidence` and `prMergeDanger`\. If the proof now fails/u,
  );
  assert.match(text, /THE TEMPLATE/u);
  assert.match(text, /The title is not yours to change\./u);
  assert.doesNotMatch(text, /\{\{/u);
});
