// Runs provider-selection workflow fixtures and checks identity at every model phase.
import assert from "node:assert/strict";
import { runTask } from "./engine.mjs";

export async function selectedTask(provider, task, runner, directory, options) {
  const modelSelection = { provider, model: "explicit-alias" };
  return runTask(
    task,
    {
      ...runner,
      async run(phase, context) {
        if (phase !== "checks")
          assert.deepEqual(context.modelSelection, modelSelection);
        return runner.run(phase, context);
      },
    },
    directory,
    {
      ...options,
      executionConfig: {
        runner: "sandcastle",
        model: "explicit-alias",
        modelSelection,
      },
    }
  );
}
