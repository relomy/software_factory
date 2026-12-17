// Runs provider-selection workflow fixtures and checks identity at every model phase.
import assert from "node:assert/strict";
import { runTask } from "./engine.ts";

type RunTaskArguments = Parameters<typeof runTask>;

export async function selectedTask(
  provider: string,
  task: RunTaskArguments[0],
  runner: RunTaskArguments[1],
  directory: RunTaskArguments[2],
  options?: RunTaskArguments[3],
) {
  const modelSelection = { provider, model: "explicit-alias" };
  return runTask(
    task,
    {
      ...runner,
      async run(phase: string, context: { modelSelection?: unknown }) {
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
    },
  );
}
