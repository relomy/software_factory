import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  quiet,
  readState,
  runners,
  withSource,
} from "./cli-independent-task-fixtures.ts";

test("a new task-file run roots every phase in its run repository, never the source", () =>
  withSource(async ({ source, stateDir, args, root }) => {
    const recorded = runners();
    const code = await quiet(args(), {
      createPhaseRunner: recorded.createPhaseRunner,
    });
    assert.equal(code, 0);
    assert.deepEqual(
      [...new Set(recorded.phases.map(({ phase }) => phase))],
      ["implementation", "checks", "review"],
    );
    const repositoryPath = join(
      root,
      "state",
      "runtime",
      "task-one",
      "repository",
    );
    for (const { context } of recorded.phases) {
      assert.equal(context.runRepository.repositoryPath, repositoryPath);
      assert.notEqual(context.runRepository.repositoryPath, source);
    }
    assert.equal(
      (await readState(stateDir)).runRepository.status,
      "initialized",
    );
  }));
