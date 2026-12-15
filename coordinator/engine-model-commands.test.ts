import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { task, coordinatorIdentity } from "./engine-fixtures.ts";
import type { PhaseContext } from "./run-task-types.ts";

test("the commands each turn's evidence carries are saved per session in the phase's history, a resumed turn replacing its earlier read", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-commands-"));
  const record = (
    commands: { command: string }[],
    sessionPath = "/s/a.jsonl",
  ) => ({
    sessionPath,
    commands,
  });
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: PhaseContext) {
            if (phase !== "implementation") return;
            await context.captureEvidence!({
              modelCommands: record([{ command: "one" }]),
            });
            await context.captureEvidence!({
              modelCommands: record([{ command: "one" }, { command: "two" }]),
            });
            await context.captureEvidence!({
              modelCommands: record([{ command: "other" }], "/s/b.jsonl"),
            });
            return { result: "unexpected" };
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /Unsupported implementation result/,
    );
    const state = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    ) as { history: { modelCommands: unknown }[] };
    assert.deepEqual(state.history[0]!.modelCommands, [
      record([{ command: "one" }, { command: "two" }]),
      record([{ command: "other" }], "/s/b.jsonl"),
    ]);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
