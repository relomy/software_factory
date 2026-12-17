// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { fields } from "./shape-parsers.ts";
import { report } from "./fixtures/explore.mjs";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("Explore's run-started records the coordinator's commit, while startingCommit stays the target's head", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async () =>
    ({ run: async () => report, close: async () => {} }) as never;
  assert.equal(await main(f.args, f.dependencies), 0);
  const { runId } = await f.saved();
  const stateDirectory = join(f.args[2]!, "state");
  const lines = (
    await readFile(
      join(stateDirectory, "diagnostics", runId, "coordinator-lifecycle.jsonl"),
      "utf8",
    )
  )
    .trim()
    .split("\n")
    .map((line) => fields(JSON.parse(line) as unknown, "lifecycle line"));
  const started = lines.find(({ event }) => event === "run-started")!;
  const coordinatorCheckout = fileURLToPath(new URL("..", import.meta.url));
  assert.equal(
    started.coordinatorCommit,
    git(coordinatorCheckout, "rev-parse", "HEAD"),
  );
  assert.equal(typeof started.coordinatorDirty, "boolean");
  assert.equal(started.startingCommit, f.head);
  assert.notEqual(started.coordinatorCommit, started.startingCommit);
  assert.equal(JSON.stringify(started).includes(f.args[2]!), false);
  for (const value of Object.values(started)) {
    assert.equal(
      JSON.stringify(value).includes(coordinatorCheckout.replace(/\/$/, "")),
      false,
    );
  }
});
