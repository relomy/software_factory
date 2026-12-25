// A run that ends before it was accepted leaves `agent:needs-attention` on its issue, since its request is consumed and
// nothing retries it. A refused request, and a run that does not manage attention, leave nothing.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { admitActivity } from "./activity.ts";
import { scenario } from "./activity-fixtures.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import {
  request,
  runWith,
  withDirectories,
} from "./activity-failure-fixture.ts";

const ATTENTION = "agent:needs-attention";

const failsBeforeReady = () => ({
  reportsReadiness: true,
  run: async () => {
    throw new Error("preflight rejected");
  },
});

test("a run that fails before it was accepted adds agent:needs-attention and not agent:in-progress", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity } = request(state, tracker, { clearAttention: true });
    const outcome = await runWith(state, { activity }, failsBeforeReady());
    assert.ok("error" in outcome || outcome.status === "failed");
    assert.deepEqual(tracker.labels, ["bug", ATTENTION]);
    assert.deepEqual(operations(tracker), ["read", "add", "read"]);
  }));

test("a failed write of that label warns with the manual repair and the run still ends failed", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({
      hooks: {
        add: () => {
          throw new Error("add refused");
        },
      },
    });
    const { activity, warnings } = request(state, tracker, {
      clearAttention: true,
    });
    const outcome = await runWith(state, { activity }, failsBeforeReady());
    assert.match(String((outcome as { error?: unknown }).error), /preflight/u);
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0]!,
      /^Activity label agent:needs-attention on issue o\/r#7 add failed: .*; execution is unaffected; after `status` shows the execution ended .*add the agent:needs-attention label in GitHub$/u,
    );
  }));

test("a run that does not manage attention leaves its issue alone when it fails before acceptance", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity } = request(state, tracker);
    await runWith(state, { activity }, failsBeforeReady());
    assert.deepEqual(tracker.calls, []);
  }));

test("a refused request leaves no label, whatever the label a running run holds", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug", "agent:in-progress"] });
    const { activity } = request(state, tracker, { clearAttention: true });
    await mkdir(state, { recursive: true });
    const controller = await admitActivity({
      activity,
      stateDirectory: state,
      taskId: "activity-task",
      statePath: join(state, "activity-task.json"),
      persist: async () => {},
    });
    await controller.finalize({ refused: true });
    assert.deepEqual(tracker.calls, []);
    assert.deepEqual(tracker.labels, ["bug", "agent:in-progress"]);
    // The same controller without the refusal is a failure before acceptance.
    await controller.finalize();
    assert.ok(tracker.labels.includes(ATTENTION));
  }));

test("a run that completes normally after acceptance is unchanged: it never takes the unaccepted path", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const { activity } = request(state, tracker, { clearAttention: true });
    await runWith(state, { activity }, scenario("human-review"));
    assert.deepEqual(tracker.labels, ["bug"]);
  }));
