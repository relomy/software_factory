import assert from "node:assert/strict";
import test from "node:test";
import {
  exploreTerminated,
  recordEnded,
  recordResolved,
  recordTerminated,
  updateBranchNeedsOwner,
} from "./saved-record-end.ts";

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
