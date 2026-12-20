// What the runner reports of the worktree's changes: `git status --porcelain` as it is, so a path keeps its first letter.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  fakeSandbox,
  fakeWorktrees,
  phaseContext,
  resultBlock,
  runnerOptions,
  runnerRoot,
} from "./sandcastle-runner-fakes.ts";

test("the working tree status keeps the leading space of an unstaged edit, so the first path keeps its first letter", async () => {
  const root = await runnerRoot();
  const model = fakeSandbox({
    head: root.head,
    run: async () => ({
      stdout: resultBlock({ result: "question", questions: ["Which?"] }),
      commits: [],
      iterations: [],
    }),
  });
  const runner = new SandcastlePhaseRunner(
    runnerOptions(root, fakeWorktrees(() => model).createWorktreeImpl),
  );
  try {
    await runner.run(
      "implementation",
      phaseContext(root.head, { currentHead: root.head }),
    );
    model.status = " M src/a.ts\n M src/b.ts\n";
    assert.equal(
      await runner.readWorkingTreeStatus(),
      " M src/a.ts\n M src/b.ts",
    );
  } finally {
    await runner.close();
  }
});
