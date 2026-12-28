// A run that is stopped while publication validates does not push: the validation cannot be cancelled, so the stop is
// checked immediately before the push, in both publications (the draft pull request and the review's update).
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
  await assert.rejects(
    runReview(
      { result: "reviewed", reviewedHead: implemented },
      {
        mode: "implementation",
        signal: controller.signal,
        duringValidation: () => controller.abort(new Error("Received SIGTERM")),
      },
    ),
    /Received SIGTERM/u,
  );
});

test("a stop during the validation of a review's update pushes nothing", async () => {
  const controller = new AbortController();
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
      },
    ),
    /Received SIGTERM/u,
  );
});
