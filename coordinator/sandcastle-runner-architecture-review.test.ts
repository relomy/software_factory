// An architecture-review turn through the real runner: a result whose review members do not fit is resumed, not
// accepted, and an ordinary Explore is not held to them.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { report } from "./fixtures/explore.mjs";
import { runWithRealRunner } from "./sandcastle-runner-prompt-example-fixtures.ts";

const REVIEW_FOOTER =
  "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`";
const comments = (calls: unknown[]) =>
  (calls as [string, string][]).map(([, body]) => body);

test("a review turn without Areas examined is resumed and told why", async () => {
  const { state, calls } = await runWithRealRunner(
    "exploration",
    () => ({
      result: report,
      commit: false,
      then: {
        result: { ...report, areasExamined: ["Startup"] },
        commit: false,
      },
    }),
    { issueBody: REVIEW_FOOTER },
  );
  assert.match(JSON.stringify(state.continuations), /non-empty areasExamined/u);
  assert.match(comments(calls)[0]!, /### Areas examined\n\n- Startup/u);
});

test("an ordinary turn with ill-formed review members is accepted as it is, without them", async () => {
  const { state, calls } = await runWithRealRunner("exploration", () => ({
    result: { ...report, candidates: [1, 2, 3], areasExamined: [] },
    commit: false,
  }));
  assert.equal(state.continuations, undefined);
  assert.equal(state.terminationReason, "normal");
  assert.doesNotMatch(
    comments(calls)[0]!,
    /Proposed candidates|Areas examined/u,
  );
});
