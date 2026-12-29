import assert from "node:assert/strict";
import test from "node:test";
import {
  exploreTerminated,
  recordEnded,
  recordResolved,
  recordTerminated,
  updateBranchNeedsOwner,
} from "./saved-record-end.ts";
import {
  TERMINAL_STATUSES,
  UPDATE_BRANCH_NEEDS_OWNER,
  UPDATE_BRANCH_OUTCOMES,
} from "./execution-run.ts";

test("an ended update-branch run needs the owner only for an outcome that asks for it", () => {
  assert.equal(
    updateBranchNeedsOwner({
      kind: "update-branch",
      updateBranch: { outcome: "updated" },
    }),
    false,
  );
  assert.equal(
    updateBranchNeedsOwner({ kind: "update-branch", updateBranch: null }),
    false,
  );
  assert.equal(updateBranchNeedsOwner({ kind: "implement" }), false);
});

test("an Explore record with an early normal termination is stopped but neither ended nor resolved", () => {
  const record = { kind: "explore", terminationReason: "normal", activity: {} };
  assert.equal(exploreTerminated(record), true);
  assert.equal(recordTerminated(record), true);
  assert.equal(recordEnded(record), false);
  assert.equal(recordResolved(record), false);
});

test("a running Explore record is not stopped", () => {
  assert.equal(
    recordTerminated({ kind: "explore", terminationReason: null }),
    false,
  );
});

test("an update-branch record with a known outcome is stopped, ended and resolved", () => {
  const record = {
    kind: "update-branch",
    updateBranch: { outcome: "updated" },
  };
  assert.equal(recordTerminated(record), true);
  assert.equal(recordEnded(record), true);
  assert.equal(recordResolved(record), true);
});

test("an ended update-branch run needs the owner for each outcome that asks for it, and for no other", () => {
  for (const outcome of UPDATE_BRANCH_OUTCOMES)
    assert.equal(
      updateBranchNeedsOwner({
        kind: "update-branch",
        updateBranch: { outcome },
      }),
      UPDATE_BRANCH_NEEDS_OWNER.includes(outcome),
      outcome,
    );
  assert.ok(UPDATE_BRANCH_NEEDS_OWNER.length > 0);
  assert.equal(
    updateBranchNeedsOwner({
      kind: "update-branch",
      updateBranch: { outcome: UPDATE_BRANCH_NEEDS_OWNER[0] },
    }),
    true,
  );
  assert.equal(
    updateBranchNeedsOwner({
      kind: "update-branch",
      updateBranch: { outcome: "not-an-outcome" },
    }),
    false,
  );
});

test("an engine record is stopped exactly when its status is terminal", () => {
  for (const status of TERMINAL_STATUSES)
    assert.equal(recordTerminated({ status }), true, status);
  assert.equal(recordTerminated({ status: "running" }), false);
  assert.equal(recordTerminated({}), false);
});
