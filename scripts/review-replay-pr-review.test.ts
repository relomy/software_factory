// A pull request review (ADR 0019) has no schema-enforced submission, so the replay scores the result the runner built.
import assert from "node:assert/strict";
import test from "node:test";
import { entryFromRun } from "./review-replay.ts";

const defect = {
  id: "retry",
  text: "The retry loop never stops when the token is revoked.",
  keywords: ["never stops"],
};

test("a pull request review's built result is scored: its findings are counted and matched against the defects", () => {
  const entry = entryFromRun({
    repository: "relomy/software_factory",
    number: 1124,
    defects: [defect],
    summary: {
      phases: [
        {
          kind: "review",
          submissions: { available: true, attempts: [] },
          builtReview: {
            result: "reviewed",
            prReview: true,
            details: "prose",
            findings: [
              {
                axis: "spec",
                title: "Retry never stops",
                path: "src/a.ts",
                line: 12,
                body: "The loop never stops on a revoked token.",
                severity: "optional",
                confirmed: false,
                disposition: "unresolved",
                reason: "Not confirmed by the review, so it was not fixed.",
              },
            ],
          },
        },
      ],
    },
    runRecordReview: { findings: 1, fixed: 0, held: false },
    seconds: 1,
  });
  assert.equal(entry.status, "replayed");
  assert.equal(entry.findings?.submitted, 1);
  assert.equal(entry.review?.criteria.length, 0);
  assert.ok(
    entry.toCheck.some((line) => line.includes("Suspected, not confirmed")),
  );
  assert.equal(entry.defects[0]?.result, "matched");
});
