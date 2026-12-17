// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { outcomeOf, scenario } from "./activity-fixtures.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { labelChange, savedRecord } from "./activity-record-fixtures.ts";
import { text } from "./shape-parsers.ts";
import type { FakeTracker } from "./activity-typed-fixtures.ts";
import type { ActivityRequest } from "./activity.ts";
// Ancillary activity failures never change a run: each failure boundary against a control run, failed
// checkpoints, lost acknowledgements and the one observation-based retry. Shared fixture: `activity-failure-fixture.ts`.
import {
  LABEL,
  control,
  never,
  request,
  runWith,
  withDirectories,
} from "./activity-failure-fixture.ts";

/** What a failure boundary changes: the tracker, or the activity request. */
interface Boundary {
  tracker?: FakeTracker;
  extra?: Partial<ActivityRequest>;
}

const boundaries: Record<string, () => Boundary> = {
  "tracker construction fails": () => ({
    extra: {
      createTracker: () => {
        throw new Error("no usable credential");
      },
    },
  }),
  "reading labels fails": () => ({
    tracker: fakeTracker({
      hooks: {
        read: () => {
          throw new Error("observation unavailable");
        },
      },
    }),
  }),
  "the add fails without effect": () => ({
    tracker: fakeTracker({
      hooks: {
        add: () => {
          throw new Error("add refused");
        },
      },
    }),
  }),
  "the remove fails without effect": () => ({
    tracker: fakeTracker({
      hooks: {
        remove: () => {
          throw new Error("remove refused");
        },
      },
    }),
  }),
  "verification reads fail": () => {
    let reads = 0;
    return {
      tracker: fakeTracker({
        hooks: {
          read: (_, labels) => {
            reads += 1;
            if (reads % 2 === 0) throw new Error("verification unavailable");
            return [...labels];
          },
        },
      }),
    };
  },
  "the add hangs past the budget": () => ({
    tracker: fakeTracker({ hooks: { add: never } }),
  }),
  "the remove hangs past the budget": () => ({
    tracker: fakeTracker({ hooks: { remove: never } }),
  }),
  "the prerequisite checkpoint cannot be saved": () => ({
    extra: {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "pending") throw new Error("disk full");
        return save();
      },
    },
  }),
  "the acknowledgement checkpoint cannot be saved": () => ({
    extra: {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "confirmed") throw new Error("disk full");
        return save();
      },
    },
  }),
};

for (const [name, build] of Object.entries(boundaries)) {
  test(`${name}: the outcome, work and exit match the control run, with only bounded warnings and diagnostics`, () =>
    withDirectories(async ({ root, state }) => {
      const { tracker = fakeTracker(), extra } = build();
      const { activity, warnings } = request(state, tracker, extra);
      const result = await runWith(state, { activity });
      assert.equal(result.error, undefined);
      const saved = await savedRecord(state, "activity-task");
      assert.deepEqual(outcomeOf(saved), await control(root));
      assert.equal(JSON.stringify(saved).includes("Error:"), false);
      assert.equal(
        text(saved.activity?.sync?.detail ?? "", "detail").length <= 301,
        true,
      );
      assert.notEqual(warnings.length, 0);
    }));
}

test("a failed prerequisite checkpoint skips the mutation, and a failed acknowledgement is never claimed confirmed", () =>
  withDirectories(async ({ state }) => {
    const first = fakeTracker();
    const { activity } = request(state, first, {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "pending") throw new Error("disk full");
        return save();
      },
    });
    await runWith(state, { activity });
    assert.equal(operations(first).includes("add"), false);
    assert.equal(operations(first).includes("remove"), false);

    await rm(state, { recursive: true });
    const second = fakeTracker();
    const unacknowledged = request(state, second, {
      bookkeeping: async (diagnostic, save) => {
        if (diagnostic.status === "confirmed") throw new Error("disk full");
        return save();
      },
    });
    await runWith(state, { activity: unacknowledged.activity });
    // The add happened and the acknowledgement failed to save: the record never says confirmed.
    assert.equal(operations(second).includes("add"), true);
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.sync?.status, "pending");
    assert.equal(JSON.stringify(saved).includes('"confirmed"'), false);
  }));

test("a lost acknowledgement after a successful effect is settled by observation, not replayed", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({
      hooks: {
        add: (call, labels) => {
          labels.push(labelChange(call).label);
          throw new Error("connection reset after the request was accepted");
        },
      },
    });
    const { activity } = request(state, tracker);
    const result = await runWith(state, { activity });
    assert.equal(result.status, "human-review");
    assert.equal(operations(tracker).filter((op) => op === "add").length, 1);
    assert.equal(tracker.labels.includes(LABEL), false);
  }));

test("one observation-based retry reloads local and remote facts, preserves concurrent labels, then stops", () =>
  withDirectories(async ({ state }) => {
    let adds = 0;
    const tracker = fakeTracker({
      labels: ["bug"],
      hooks: {
        add: (call, labels) => {
          adds += 1;
          // The first effect is lost; a human adds a label at the same time.
          if (adds === 1) labels.push("human-added");
          else labels.push(labelChange(call).label);
        },
      },
    });
    const { activity } = request(state, tracker);
    await runWith(state, { activity });
    assert.deepEqual(operations(tracker).slice(0, 6), [
      "read",
      "add",
      "read",
      "read",
      "add",
      "read",
    ]);
    assert.deepEqual(tracker.labels.toSorted(), ["bug", "human-added"]);

    await rm(state, { recursive: true });
    const stubborn = fakeTracker({ hooks: { add: () => {} } });
    const second = request(state, stubborn);
    const result = await runWith(state, { activity: second.activity });
    assert.equal(result.status, "human-review");
    // Never a third attempt.
    assert.equal(operations(stubborn).filter((op) => op === "add").length, 2);
    assert.equal(
      (await savedRecord(state, "activity-task")).activity?.sync?.status,
      "unchanged",
    );
  }));

test("a retry stops when current local facts can no longer be observed safely", () =>
  withDirectories(async ({ state }) => {
    let adds = 0;
    const tracker = fakeTracker({
      hooks: {
        add: async () => {
          adds += 1;
          // The saved record changes underneath (another attempt owns it): the retry must not mutate.
          const saved = await savedRecord(state, "activity-task");
          assert.ok(saved.activity);
          saved.activity.attempt = "someone-else";
          const { writeFile } = await import("node:fs/promises");
          await writeFile(
            join(state, "activity-task.json"),
            JSON.stringify(saved),
          );
        },
      },
    });
    const { activity } = request(state, tracker);
    await runWith(state, { activity });
    assert.equal(adds, 1);
  }));

test("a failed removal tells the operator to remove the stale label in GitHub, with no command or credential", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({
      hooks: {
        remove: () => {
          throw new Error("remove refused");
        },
      },
    });
    const { activity, warnings } = request(state, tracker);
    await runWith(state, { activity });
    const warning = warnings.join("\n");
    assert.match(
      warning,
      /Activity label agent:in-progress on issue o\/r#7 removal failed: .*; execution is unaffected; after `status` shows the execution ended \(or after `abandon`\), remove the stale agent:in-progress label in GitHub/u,
    );
    assert.doesNotMatch(warning, /coordinator\/cli\.ts|--unattended|--writer/u);
  }));

test("finalize sets needs-attention even when removing in-progress fails", () =>
  withDirectories(async ({ state }) => {
    const tracker = fakeTracker({
      hooks: {
        remove: () => {
          throw new Error("remove refused");
        },
      },
    });
    const { activity } = request(state, tracker, { clearAttention: true });
    await runWith(state, { activity }, scenario("needs-human"));
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.sync?.status, "failed");
    assert.equal(saved.activity?.attentionSync?.operation, "add");
    assert.equal(saved.activity?.attentionSync?.status, "confirmed");
    assert.ok(tracker.labels.includes("agent:needs-attention"));
  }));

test("a failed attention clear at admission defers the correction to the final outcome, which can need the label", () =>
  withDirectories(async ({ state }) => {
    const attention = "agent:needs-attention";
    const tracker = fakeTracker({
      labels: ["bug", attention],
      hooks: {
        remove: (call, labels) => {
          const { label } = labelChange(call);
          if (label === attention) throw new Error("remove refused");
          labels.splice(labels.indexOf(label), 1);
        },
      },
    });
    const { activity, warnings } = request(state, tracker, {
      clearAttention: true,
    });
    const result = await runWith(state, { activity }, scenario("needs-human"));
    assert.equal(result.status, "needs-human");
    // The final outcome needs attention and its label is in place.
    assert.deepEqual(tracker.labels, ["bug", attention]);
    const saved = await savedRecord(state, "activity-task");
    assert.equal(saved.activity?.attentionSync?.operation, "add");
    assert.match(
      String(saved.activity?.attentionSync?.status),
      /^(confirmed|unchanged)$/u,
    );
    // The only warning is the admission one, and it gives no unconditional removal.
    assert.equal(warnings.length, 1);
    const warning = warnings.join("\n");
    assert.match(
      warning,
      /^Activity label agent:needs-attention on issue o\/r#7 removal at admission failed: .*; execution is unaffected; after `status` shows the execution ended \(or after `abandon`\), keep the agent:needs-attention label in GitHub only if the final saved outcome needs attention, and remove it otherwise$/u,
    );
    assert.doesNotMatch(warning, /remove the stale/u);
  }));
