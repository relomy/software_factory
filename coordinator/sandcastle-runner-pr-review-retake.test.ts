// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The retake of a review's screenshots after its fix turn (#1310), through a pull request review's own turns and the
// coordinator's checks: the second fix is checked as the first is.
import assert from "node:assert/strict";
import test from "node:test";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";
import {
  FIXED,
  LIST,
  failure,
  reviewWith,
} from "./sandcastle-runner-pr-review-fixtures.ts";

// The retake after a fix (#1310), through the pull request review's own turns: a fake runner decides, the review's
// session is resumed for each turn.
const FIXED_AGAIN = "8".repeat(40);
const REPAIRED_AGAIN = "7".repeat(40);
const outcome = (status: "fixed" | "unresolved", commit: string | null) =>
  block(
    JSON.stringify({
      result: "fixed",
      outcomes: [
        {
          number: 1,
          status,
          reason: status === "fixed" ? null : "Still cut off.",
          commit,
        },
      ],
    }),
  );
const recheck = (
  log: string[],
): NonNullable<PhaseContext["visualRecheck"]> => ({
  beforeFix: async () => {
    log.push("before-fix");
  },
  owed: async () => true,
  open: async () => ({ directory: "/shots/retake", names: ["after--a.png"] }),
  close: async () => true,
  unchecked: () => log.push("unchecked"),
});

test("a pull request review retakes after the fix, and the second fix goes through the same checks as the first", async () => {
  const log: string[] = [];
  const run = await reviewWith([{ passed: true }, { passed: true }], {
    chain: [FIXED, FIXED_AGAIN],
    context: { visualRecheck: recheck(log) },
    turns: [
      () => LIST,
      (move) => {
        move(FIXED);
        return outcome("fixed", FIXED);
      },
      () => outcome("unresolved", null),
      (move) => {
        move(FIXED_AGAIN);
        return outcome("fixed", FIXED_AGAIN);
      },
      () => outcome("fixed", null),
    ],
  });
  assert.deepEqual(log, ["before-fix"]);
  assert.match(run.prompts[2]!, /Take the screenshots again/u);
  assert.match(run.prompts[4]!, /Take the screenshots again/u);
  // The retakes and the second fix resume the session: the first turn is the only launch.
  assert.equal(run.launches, 1);
  assert.deepEqual(run.asked, [FIXED, FIXED_AGAIN]);
  assert.equal(run.result.head, FIXED_AGAIN);
  assert.deepEqual(run.dispositions, ["fixed"]);
});

test("a second fix that fails the checks after its one repair is discarded, and its finding is unresolved", async () => {
  const log: string[] = [];
  const run = await reviewWith([{ passed: true }, failure(), failure()], {
    chain: [FIXED, FIXED_AGAIN, REPAIRED_AGAIN],
    context: { visualRecheck: recheck(log) },
    turns: [
      () => LIST,
      (move) => {
        move(FIXED);
        return outcome("fixed", FIXED);
      },
      () => outcome("unresolved", null),
      (move) => {
        move(FIXED_AGAIN);
        return outcome("fixed", FIXED_AGAIN);
      },
      (move) => {
        move(REPAIRED_AGAIN);
        return "done";
      },
    ],
  });
  assert.deepEqual(run.asked, [FIXED, FIXED_AGAIN, REPAIRED_AGAIN]);
  assert.ok(run.commands.includes(`git reset --hard ${FIXED}`));
  assert.equal(run.result.head, FIXED);
  assert.deepEqual(run.dispositions, ["unresolved"]);
  assert.match(run.reasons[0]!, /configured checks/u);
  assert.deepEqual(log, ["before-fix"]);
});
