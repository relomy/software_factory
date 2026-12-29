// A run that fails reports why it failed, even when the saved record at its task id cannot be read.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  commitFile,
  factoryJson,
  recordingRunners,
  withRoot,
  writeTask,
} from "./cli-config-fixtures.ts";
import { main } from "./cli.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";

test("a run the engine refuses reports the refusal when the saved record of its task has the wrong shape", (t) =>
  withRoot(async ({ root, repository, stateDir }) => {
    const head = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["true"] }),
      "configure",
    );
    const taskPath = await writeTask(root, {
      id: "unreadable",
      input: { head },
    });
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "unreadable.json"),
      JSON.stringify({ taskId: "unreadable", status: 3 }),
    );
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "error", () => {});
    await assert.rejects(
      main(
        [
          "run",
          "--task",
          taskPath,
          "--repo",
          repository,
          "--state-dir",
          stateDir,
        ],
        {
          coordinatorIdentity,
          createPhaseRunner: recordingRunners({}).createPhaseRunner,
        },
      ),
      /Task unreadable already has a state record/u,
    );
  }));
