import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildRunReport, type RunReportState } from "./report.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { task, coordinatorIdentity } from "./engine-fixtures.ts";

interface IgnoreContext {
  recordSandcastleIgnore(outcome: unknown): Promise<unknown>;
}
interface HooksContext {
  recordSandboxHooks(outcome: unknown): Promise<unknown>;
}
interface ContinuationContext {
  recordContinuation(record: unknown): Promise<unknown>;
}

// A saved run read back as JSON, checked before the report reads it.
const isReportState = (value: unknown): value is RunReportState =>
  isRecord(value) &&
  typeof value.taskId === "string" &&
  Array.isArray(value.history);

// The saved run file of the pilot task.
const readSaved = async (stateDirectory: string) => {
  const saved = readJson(
    await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
  );
  assert.ok(isReportState(saved));
  return saved;
};

test("the Sandcastle ignore outcome is recorded in state", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-sandcastle-ignore-state-"),
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: IgnoreContext) {
            await context.recordSandcastleIgnore({ outcome: "created" });
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = await readSaved(stateDirectory);
    assert.deepEqual(saved.sandcastleIgnore, { outcome: "created" });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("the sandbox hooks outcome is recorded in state, shown in the report, and an unavailable one is called out", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-sandbox-hooks-state-"),
  );
  const outcome = {
    outcome: "unavailable",
    directory: ".husky/_",
    reason: "it does not exist in the source checkout",
  };
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: HooksContext) {
            await context.recordSandboxHooks(outcome);
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = await readSaved(stateDirectory);
    assert.deepEqual(saved.sandboxHooks, outcome);
    assert.match(
      buildRunReport(saved),
      /Git hooks UNAVAILABLE in the sandbox: \.husky\/_ is configured but it does not exist/,
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a continuation the runner recorded is kept on the phase's history entry and shown in the report, whether or not the phase then succeeds", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-continuation-state-"),
  );
  const continuation = {
    kind: "missing",
    reason: "Agent output contained no <factory-result> block",
    evidence: [
      "evidence/pilot-task/implementation-attempt-001-a.json",
      "evidence/pilot-task/implementation-attempt-001-b.json",
    ],
  };
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: ContinuationContext) {
            await context.recordContinuation(continuation);

            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = await readSaved(stateDirectory);
    assert.ok(saved.history);
    assert.deepEqual(
      saved.history.map((entry) => [entry.phase, entry.status]),
      [["implementation", "failed"]],
    );
    for (const entry of saved.history) {
      assert.ok(isRecord(entry));
      assert.deepEqual(entry.continuation, continuation);
    }
    assert.match(
      buildRunReport(saved),
      /- implementation: failed \(later failure\)\n {2}- The model was resumed once after its turn had no <factory-result> block \(Agent output contained no <factory-result> block\)\./,
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
