// Issue activity through the engine entry paths (manual task files, explicit --source-issue, both supported
// resumes) at the CLI seam: injected phase runner and label transport over real temporary Git repositories.
// Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";
import { outcomeOf } from "./activity-fixtures.ts";
import { fakeTracker, operations } from "./activity-typed-fixtures.ts";
import { runSummary } from "./activity-record-fixtures.ts";
import { text } from "./shape-parsers.ts";
import type { FakeTracker } from "./activity-typed-fixtures.ts";
// Issue activity through the engine entry paths at the CLI seam: a manual task file with input.sourceIssue, a
// runner that reports readiness, failures before the first turn, and ancillary failures against a control run.
// Shared fixture: `activity-entry-fixture.ts`. Never a model, GitHub or the real home directory.
import {
  checksFailed,
  dependencies,
  readJson,
  runCli,
  runners,
  withFixture,
} from "./activity-entry-fixture.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import type {
  EntryFixture,
  TransportRequest,
} from "./activity-entry-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

/** How a pre-work failure is staged: a change to the checkout, or a phase runner that fails. */
interface PreWorkScript {
  prepare?: (fixture: EntryFixture) => unknown;
  phaseRunner?: () => ReturnType<typeof runners>;
}

test("a manual task with input.sourceIssue saves its association before the label is added and removes it from the saved end", () =>
  withFixture(async (fixture) => {
    const seen: { add?: unknown[]; remove?: unknown[] } = {};
    const tracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation !== "add" && operation !== "remove") return;
        const saved = await readJson(fixture.statePath());
        seen[operation] = [saved.status, saved.sourceAssociation];
      },
    });
    const built: TransportRequest[] = [];
    const out = await runCli(fixture.args(), dependencies({ tracker, built }));
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(seen.add, ["running", { repo: "o/r", issue: 7 }]);
    assert.equal(seen.remove?.[0], "human-review");
    assert.deepEqual(tracker.labels, ["bug"]);
    // One transport serves the add and the removal.
    assert.deepEqual(built, [{ repo: "o/r", number: 7, kind: "issue" }]);
    const saved = await readJson(fixture.statePath());
    assert.equal(saved.activity?.policy, "enabled");
    assert.equal(saved.activity?.sync?.status, "confirmed");
    // The lazily built transport's identity is recorded, as for report writers.
    assert.deepEqual(saved.writerIdentity, {
      mode: "gh-fallback",
      login: "operator",
    });
    assert.equal(runSummary(out.out[0]).activity?.policy, "enabled");
  }));

test("a manual task without a source issue runs normally with a visible skip and builds no transport", () =>
  withFixture(
    async (fixture) => {
      const tracker = fakeTracker();
      const built: TransportRequest[] = [];
      const out = await runCli(
        fixture.args(),
        dependencies({ tracker, built }),
      );
      assert.equal(out.code, 0);
      assert.deepEqual(built, []);
      assert.deepEqual(tracker.calls, []);
      assert.match(out.err.join("\n"), /skipped \(missing-association/);
      const saved = await readJson(fixture.statePath());
      assert.equal(saved.sourceAssociation, undefined);
      assert.equal(saved.activity?.skipReason, "missing-association");
    },
    { sourceIssue: null },
  ));

test("a runner that reports readiness is accepted once, when it announces the first turn, not at the start of the run", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const seen: [string, string[]][] = [];
    const phaseRunner = runners(
      {
        async implementation(context) {
          seen.push(["before", operations(tracker)]);
          await context.readyForFirstTurn();
          await context.readyForFirstTurn();
          seen.push(["after", operations(tracker)]);
          return { result: "implemented", head: context.currentHead };
        },
        async checks(context) {
          await context.readyForFirstTurn();
          return { result: "passed" };
        },
      },
      { reportsReadiness: true },
    );
    const out = await runCli(
      fixture.args(),
      dependencies({ tracker, phaseRunner }),
    );
    assert.equal(out.code, 0, out.err.join("\n"));
    assert.deepEqual(seen[0], ["before", []]);
    assert.deepEqual(seen[1], ["after", ["read", "add", "read"]]);
    assert.equal(operations(tracker).filter((x) => x === "add").length, 1);
    assert.equal(operations(tracker).filter((x) => x === "remove").length, 1);
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

const ENGINE_PRE_WORK_FAILURES: [string, RegExp, PreWorkScript][] = [
  [
    "missing generated hooks",
    /npm run setup/u,
    {
      prepare: (fixture) =>
        git(fixture.source, "config", "core.hooksPath", ".husky/_"),
    },
  ],
  [
    "another repository-initialization failure",
    /repository-relative hooks/u,
    {
      prepare: (fixture) =>
        git(fixture.source, "config", "core.hooksPath", "/nonexistent-hooks"),
    },
  ],
  [
    "a sandbox probe or API-key preflight failure",
    /preflight rejected/u,
    {
      phaseRunner: () =>
        runners(
          {
            async implementation() {
              throw new Error("preflight rejected");
            },
          },
          { reportsReadiness: true },
        ),
    },
  ],
];

for (const [name, message, script] of ENGINE_PRE_WORK_FAILURES) {
  test(`${name} before the first turn adds and removes no label and still ends failed`, () =>
    withFixture(async (fixture) => {
      await script.prepare?.(fixture);
      const tracker = fakeTracker({ labels: ["bug"] });
      const out = await runCli(
        fixture.args(),
        dependencies({ tracker, phaseRunner: script.phaseRunner?.() }),
      );
      assert.equal(out.code, 1, "the run fails");
      assert.deepEqual(tracker.calls, []);
      const saved = await readJson(fixture.statePath());
      assert.equal(saved.status, "failed");
      assert.ok(saved.error !== undefined);
      assert.match(text(saved.error, "error"), message);
      assert.equal(saved.activity, undefined);
    }));
}

test("a runner creation failure adds and removes no label", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker({ labels: ["bug"] });
    const out = await runCli(fixture.args(), {
      ...dependencies({ tracker }),
      createPhaseRunner: async () => {
        throw new Error("runner unavailable");
      },
    });
    assert.ok(out.thrown instanceof Error);
    assert.match(out.thrown?.message ?? "", /runner unavailable/u);
    assert.deepEqual(tracker.calls, []);
  }));

// Ancillary failures never change what an entry path does: each run is compared with its control.
const failures: Record<string, (tracker: FakeTracker) => MainDependencies> = {
  "transport construction": (tracker) => ({
    ...dependencies({ tracker }),
    createActivityTracker: async () => {
      throw new Error("no credential");
    },
  }),
  "label observation": () =>
    dependencies({
      tracker: fakeTracker({
        hooks: {
          read: async () => {
            throw new Error("transport down");
          },
        },
      }),
    }),
  "label mutation": () =>
    dependencies({
      tracker: fakeTracker({
        hooks: {
          add: async () => {
            throw new Error("write refused");
          },
          remove: async () => {
            throw new Error("write refused");
          },
        },
      }),
    }),
};

for (const [name, build] of Object.entries(failures)) {
  test(`${name} failure leaves a manual run and its resume equal to the control`, () =>
    withFixture(async (fixture) => {
      const summary = async (extra: string[], deps: MainDependencies) => {
        const out = await runCli(fixture.args(...extra), deps);
        const saved = await readJson(fixture.statePath());
        // The writer identity is itself ancillary here: it exists only when the transport was built.
        const { writerIdentity: _identity, ...outcome } = outcomeOf(saved);
        return {
          code: out.code,
          outcome,
          warned: /Activity label/.test(out.err.join("\n")),
        };
      };
      const control = {
        first: await summary([], {
          ...dependencies({ tracker: fakeTracker() }),
          createPhaseRunner: checksFailed().createPhaseRunner,
        }),
        resumed: await summary(
          ["--resume-checks"],
          dependencies({ tracker: fakeTracker() }),
        ),
      };
      await rm(fixture.canonical, { recursive: true });
      const failing = {
        first: await summary([], {
          ...build(fakeTracker()),
          createPhaseRunner: checksFailed().createPhaseRunner,
        }),
        resumed: await summary(["--resume-checks"], build(fakeTracker())),
      };
      for (const step of [
        "first",
        "resumed",
      ] satisfies (keyof typeof control)[]) {
        assert.equal(failing[step].code, control[step].code);
        assert.deepEqual(failing[step].outcome, control[step].outcome);
        assert.equal(failing[step].warned, true);
      }
      assert.equal(control.first.warned, false);
    }));
}
