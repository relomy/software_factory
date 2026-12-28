// A run that is stopped while publication validates does not push: the validation cannot be cancelled, so the stop is
// checked immediately before the push, in both publications (the draft pull request and the review's update). A
// publication with nothing to push is not stopped by that check.
import assert from "node:assert/strict";
import test from "node:test";
import {
  edited,
  implemented,
  prText,
  runReview,
  start,
} from "./review-report-fixture.ts";

test("a stop during the validation of the draft pull request's publication pushes nothing", async () => {
  const controller = new AbortController();
  const pushes: string[] = [];
  await assert.rejects(
    runReview(
      { result: "reviewed", reviewedHead: implemented },
      {
        mode: "implementation",
        signal: controller.signal,
        duringValidation: () => controller.abort(new Error("Received SIGTERM")),
        pushes,
      },
    ),
    /Received SIGTERM/u,
  );
  assert.deepEqual(pushes, []);
});

test("a stop during the validation of a review's update pushes nothing", async () => {
  const controller = new AbortController();
  const pushes: string[] = [];
  await assert.rejects(
    runReview(
      {
        result: "reviewed",
        reviewedHead: start,
        head: edited,
        ...prText,
      },
      {
        signal: controller.signal,
        duringValidation: () => controller.abort(new Error("Received SIGTERM")),
        pushes,
      },
    ),
    /Received SIGTERM/u,
  );
  assert.deepEqual(pushes, []);
});

test("a stop just after a review with nothing to push still posts its comment", async () => {
  const controller = new AbortController();
  const result = await runReview(
    { result: "reviewed", reviewedHead: start },
    {
      signal: controller.signal,
      duringRemoteRead: () => controller.abort(new Error("Received SIGTERM")),
    },
  );
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(result.pushes, []);
  assert.equal(result.comments.length, 1);
});
