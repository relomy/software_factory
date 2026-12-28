// `closeAfterStop` (coordinator/update-branch/close.ts): the close's outcome decides the lease and what the caller sees,
// whatever happened to the save of a stopped run's end.
import assert from "node:assert/strict";
import test from "node:test";
import { closeAfterStop } from "./update-branch/close.ts";

function stopped() {
  const controller = new AbortController();
  controller.abort(new Error("Received SIGTERM"));
  return controller.signal;
}

test("a close that fails is the error the caller sees, also when the end of the stopped run cannot be saved", async () => {
  const saved: { cleanupError?: string } = {};
  const lease: { cleanupError?: string } = {};
  await assert.rejects(
    closeAfterStop(
      { close: () => Promise.reject(new Error("children may still run")) },
      undefined,
      {
        signal: stopped(),
        lease,
        saved,
        saveStop: () => Promise.reject(new Error("disk full")),
      },
    ),
    /children may still run/u,
  );
  assert.match(saved.cleanupError ?? "", /children may still run/u);
  assert.match(lease.cleanupError ?? "", /children may still run/u);
});

test("a confirmed close of a stopped run whose end cannot be saved still fails with the save's error", async () => {
  let closed = false;
  await assert.rejects(
    closeAfterStop(
      {
        close: () => {
          closed = true;
        },
      },
      undefined,
      {
        signal: stopped(),
        lease: {},
        saved: {},
        saveStop: () => Promise.reject(new Error("disk full")),
      },
    ),
    /disk full/u,
  );
  assert.equal(closed, true);
});
