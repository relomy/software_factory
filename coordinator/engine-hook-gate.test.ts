import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.ts";
import { runTask } from "./engine.ts";
import type { PhaseContext, RunTaskOptions } from "./run-task-types.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

type HookGate = NonNullable<RunTaskOptions["hookGate"]>;

// The report body of a finished run, which the state carries as unknown.
const reportBody = (report: unknown) => {
  assert.ok(isRecord(report) && typeof report.body === "string");
  return report.body;
};

function hookGateRun({ gate }: { gate: HookGate }) {
  return async (stateDirectory: string) => {
    const calls: string[] = [];
    const state = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          calls.push(phase);

          if (phase === "implementation")
            return implemented("3".repeat(40), { summary: "Done." });
          if (phase === "checks") return { result: "passed" };
          if (phase === "correction")
            return implemented(
              String(3 + calls.filter((n) => n === "correction").length).repeat(
                40,
              ),
            );
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity, hookGate: gate, report: { local: true } },
    );
    return { state, calls };
  };
}

test("the hook gate runs once over the whole range, before review, and records no bypass when clean", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-hook-ok-"));
  const gateCalls: unknown[] = [];
  try {
    const { state, calls } = await hookGateRun({
      async gate(range: Parameters<HookGate>[0]) {
        gateCalls.push(range);
        return { detected: false, evidence: [], hookChanges: [] };
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.deepEqual(calls, ["implementation", "checks", "review"]);
    assert.deepEqual(gateCalls, [
      { base: task.input.head, head: "3".repeat(40) },
    ]);
    assert.deepEqual(state.hookBypass, {
      detected: false,
      evidence: [],
      hookChanges: [],
    });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a model commit that edits hook files is flagged in run state and the report without ending the run", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-hook-edit-"));
  const hookChanges = [
    { commit: "3".repeat(40), paths: [".githooks/commit-msg"] },
  ];
  try {
    const { state } = await hookGateRun({
      async gate() {
        return { detected: false, evidence: [], hookChanges };
      },
    })(stateDirectory);

    assert.equal(state.status, "human-review");
    assert.deepEqual(state.hookBypass?.hookChanges, hookChanges);
    const body = reportBody(state.report);
    assert.match(body, /Hook files changed/);
    assert.match(body, /\.githooks\/commit-msg/);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a hook bypass that correction cannot fix ends the run needs-human and is recorded and reported", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-hook-bypass-"));
  const evidence = ["3333: commit-msg rejects this commit: bad subject"];
  try {
    const { state, calls } = await hookGateRun({
      async gate() {
        return { detected: true, evidence, hookChanges: [] };
      },
    })(stateDirectory);

    assert.equal(state.status, "needs-human");
    assert.deepEqual(calls, [
      "implementation",
      "checks",
      "correction",
      "checks",
      "correction",
      "checks",
    ]);
    assert.deepEqual(state.hookBypass, {
      detected: true,
      evidence,
      hookChanges: [],
    });
    assert.equal(state.correctionCycles, 2);
    const body = reportBody(state.report);
    assert.match(body, /hook bypass/i);
    assert.match(body, /commit-msg rejects this commit/);
    const saved = readJson(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
    assert.ok(isRecord(saved));
    assert.deepEqual(saved.hookBypass, {
      detected: true,
      evidence,
      hookChanges: [],
    });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

for (const provider of ["codex", "claude"])
  for (const hookFailed of [false, true])
    test(`${provider}: unknown checks stop before hook-gate correction (${hookFailed})`, async (t) => {
      const directory = await mkdtemp(
        join(tmpdir(), "factory-unknown-selection-"),
      );
      t.after(() => rm(directory, { recursive: true, force: true }));
      let corrections = 0;
      const state = await selectedTask(
        provider,
        task,
        {
          async run(phase: string, context: PhaseContext) {
            if (phase === "implementation") return implemented("2".repeat(40));
            if (phase === "checks") {
              if (context.baseline) throw new Error("baseline unavailable");
              return { result: "failed", findings: ["unknown check"] };
            }
            assert.equal(phase, "correction");
            assert.ok(context.findings?.includes("[unknown] unknown check"));
            corrections++;
            return implemented("3".repeat(40));
          },
        },
        directory,
        {
          coordinatorIdentity,
          hookGate: async () => ({
            detected: hookFailed,
            evidence: hookFailed ? ["hook rejection"] : [],
            hookChanges: [],
          }),
        },
      );
      assert.equal(corrections, 0);
      assert.equal(state.status, "checks-failed");
      assert.equal(state.hookBypass, undefined);
      assert.equal(
        state.checkAttempts?.at(-1)?.attribution?.[0]?.attribution,
        "unknown",
      );
    });
