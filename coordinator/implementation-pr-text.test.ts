// The implementer's pull request text: an `implemented` result whose title or body fails validation ends `needs-human`
// with the `invalid-pr-text` reason kind before anything is published, and the report never calls it a product
// question. Fake tracker; never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.mjs";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";

for (const [name, text, error] of [
  [
    "a missing prTitle",
    { prBody: prText.prBody },
    "Result requires a non-empty prTitle",
  ],
  [
    "a prBody without a template heading",
    { ...prText, prBody: "## Summary\nChange\n## Evidence\nBefore and after" },
    "prBody must include the template heading: Merge Danger",
  ],
] as const)
  test(`an implemented result with ${name} ends invalid-pr-text and the report says so once`, () =>
    environment(async ({ work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events: TrackerEvent[] = [];
      const runner = {
        async run(phase: string) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...text };
          throw new Error(`Unexpected ${phase} phase`);
        },
      };
      const state = await runTask(
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events))
      );

      assert.equal(state.status, "needs-human");
      assert.equal(state.reasonKind, "invalid-pr-text");
      assert.equal(state.reason, error);
      assert.equal(state.questions, undefined);
      assert.equal(state.currentHead, implemented);
      assert.deepEqual(events, []);

      const report = buildRunReport(state);
      assert.match(
        report,
        /The pull request title or body the implementation returned was missing or unusable\./u
      );
      assert.match(report, /No draft pull request was opened\./u);
      assert.doesNotMatch(report, /product question/iu);
      assert.doesNotMatch(report, /reviewer's commit/iu);
      assert.equal(report.split(error).length - 1, 1, report);
    }));
