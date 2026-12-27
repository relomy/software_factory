// The mark a review's resumed turn leaves when it ends without returning (#1449) never gets in the way of the review: one
// that cannot be saved changes nothing, and an abort after the turns returned adds none.
import assert from "node:assert/strict";
import test from "node:test";
import {
  dispositions,
  list,
  settled,
  suspicion,
  withHarness,
} from "./sandcastle-runner-pr-review-harness.ts";
import { fields } from "./shape-parsers.ts";

test("a Claude review whose settle turn crashed still ends when the mark for it cannot be saved", () =>
  withHarness(
    { replies: [list(suspicion()), () => new Error("model crashed")] },
    async (harness) => {
      let refused = 0;
      const result = await harness.run(undefined, {
        captureEvidence: async (evidence: unknown) => {
          // A captured turn carries what it returned; the mark has nothing of the kind.
          if ("returned" in fields(evidence, "evidence")) return undefined;
          refused += 1;
          throw new Error("disk full");
        },
      });
      assert.equal(refused, 1);
      assert.equal(result.result, "reviewed");
      assert.deepEqual(dispositions(result), ["unresolved"]);
    },
  ));

test("an abort after a Claude review's turns returned adds no mark", () =>
  withHarness(
    {
      replies: [
        list(suspicion()),
        settled({ number: 1, status: "ruled-out", reason: "Cannot happen." }),
      ],
    },
    async (harness) => {
      const controller = new AbortController();
      await harness.run(controller.signal);
      const before = harness.evidence.length;
      controller.abort(new Error("deadline"));
      assert.equal(harness.evidence.length, before);
    },
  ));
