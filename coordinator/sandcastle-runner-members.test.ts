// The runner members the browser review runner reads are getters over the runner's settings and its task workspace
// (#639): assigning one throws, so a fake set on a runner can no longer be silently ignored by it.
import assert from "node:assert/strict";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  runnerOptions,
  runnerRoot,
} from "./sandcastle-runner-fakes.ts";

const members = [
  "task",
  "runtimeDirectory",
  "gitToolPath",
  "taskSandboxes",
] as const;

for (const member of members) {
  test(`assigning ${member} on an open runner throws and leaves the runner's own`, async () => {
    const root = await runnerRoot();
    try {
      const model = fakeSandbox({ head: root.head });
      const runner = new SandcastlePhaseRunner(
        runnerOptions(root, fakeWorktrees(() => model).createWorktreeImpl),
      );
      await runner.run("checks", phaseContext(root.head, { checkAttempt: 1 }));
      const own = runner[member];
      assert.notEqual(own, undefined);
      assert.throws(() => Object.assign(runner, { [member]: "replaced" }), {
        name: "TypeError",
        message: new RegExp(
          `^Cannot set property ${member} of .+ only a getter`,
        ),
      });
      assert.equal(runner[member], own);
      await runner.close();
    } finally {
      await root.cleanup();
    }
  });
}
