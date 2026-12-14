import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.ts";
import { task, coordinatorIdentity } from "./engine-fixtures.ts";

test("the Sandcastle ignore outcome is recorded in state", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-sandcastle-ignore-state-"),
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            await context.recordSandcastleIgnore({ outcome: "created" });
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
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
          async run(phase, context) {
            await context.recordSandboxHooks(outcome);
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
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
          async run(phase, context) {
            await context.recordContinuation(continuation);

            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
    assert.deepEqual(
      saved.history.map((entry) => [entry.phase, entry.status]),
      [["implementation", "failed"]],
    );
    for (const entry of saved.history)
      assert.deepEqual(entry.continuation, continuation);
    assert.match(
      buildRunReport(saved),
      /- implementation: failed \(later failure\)\n {2}- The model was resumed once after its turn had no <factory-result> block \(Agent output contained no <factory-result> block\)\./,
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
