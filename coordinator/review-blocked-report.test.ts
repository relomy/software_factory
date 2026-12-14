// A reviewer that is stuck returns `blocked`: an unresolved correctness finding or a material browser criterion it
// could not verify ends `needs-human` with the `blocked` reason kind and the finding or missing evidence as the
// blocker, never as a product question. An ambiguous material requirement is still a `question`. Each end is checked
// in the report the run publishes or keeps.
import assert from "node:assert/strict";
import test from "node:test";
import { edited, runReview, summary } from "./review-report-fixture.ts";

const finding =
  "Unresolved correctness finding: the retry loop can charge a card twice (src/billing.ts:42).";
const unverified =
  "Unverified material criterion: the header link opens the live view; the dev server did not start.";
const details = "Correctness\n- Unresolved: the retry loop can charge twice.";

for (const [name, blocker, mode] of [
  ["an unresolved correctness finding", finding, "review"],
  ["an unverifiable browser criterion", unverified, "implementation"],
  ["an unresolved correctness finding in a local run", finding, "local"],
] as const)
  test(`a reviewer blocked on ${name} ends blocked with it as the blocker`, async () => {
    const { report, status, comments, state } = await runReview(
      { result: "blocked", blocker, head: edited, summary, details },
      { mode },
    );
    assert.equal(status, "needs-human");
    assert.ok(state && typeof state === "object");
    assert.ok("reasonKind" in state && "blocker" in state);
    assert.equal(state.reasonKind, "blocked");
    assert.equal(state.blocker, blocker);
    assert.deepEqual(comments, []);
    assert.ok(
      report.includes(
        `This run stopped on a blocker it could not resolve: ${blocker}`,
      ),
      report,
    );
    assert.doesNotMatch(report, /product question/iu);
    assert.ok(report.includes(summary), report);
    assert.ok(report.includes(details), report);
    assert.ok(
      report.includes(`Reviewer commit ${edited} was not pushed.`),
      report,
    );
  });

test("a reviewer that finds a material requirement ambiguous still ends on a product question", async () => {
  const question = "Should an expired card be retried or dropped?";
  const { report, status, state } = await runReview(
    { result: "question", questions: [question], summary },
    { mode: "implementation" },
  );
  assert.equal(status, "needs-human");
  assert.ok(state && typeof state === "object" && "reasonKind" in state);
  assert.equal(state.reasonKind, "question");
  assert.match(report, /stopped on a product question/u);
  assert.ok(report.includes(question), report);
  assert.doesNotMatch(report, /blocker it could not resolve/u);
});
