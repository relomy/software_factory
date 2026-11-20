import assert from "node:assert/strict";
import test from "node:test";
import { runStorageDirectory } from "./run-storage-directory.mjs";

test("retry storage and runtime share a sibling directory keyed by its new run id", () => {
  const old = runStorageDirectory({
    stateDirectory: "/state",
    taskId: "task",
    runId: "old",
  });
  const retried = runStorageDirectory({
    stateDirectory: "/state",
    taskId: "task",
    runId: "new",
    retry: true,
  });
  assert.equal(old, "/state/runtime/task");
  assert.equal(retried, "/state/runtime/task-new");
  assert.notEqual(retried, old);
  assert.ok(!retried.startsWith(`${old}/`));
  assert.ok(!old.startsWith(`${retried}/`));
});
