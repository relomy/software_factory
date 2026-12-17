// How a run reports a setup command that failed: against the commit that was set up.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";

const STARTING = "1".repeat(40);
const SET_UP = "2".repeat(40);

async function endedSetupFailure(commit?: string) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-setup-commit-"));
  try {
    const state = await runTask(
      { id: "setup-commit", request: "r", input: { head: STARTING } },
      {
        async run() {
          throw Object.assign(new Error("Setup command failed"), {
            setupFailure: {
              command: "npm ci",
              exitCode: 1,
              timedOut: false,
              output: "",
              ...(commit ? { commit } : {}),
            },
          });
        },
      },
      stateDirectory,
    );
    assert.equal(state.status, "checks-failed");
    return state.setupFailure;
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

test("a setup failure that names its commit is reported against that commit", async () => {
  assert.partialDeepStrictEqual(await endedSetupFailure(SET_UP), {
    commit: SET_UP,
  });
});

test("a setup failure that names none is reported against the starting commit", async () => {
  assert.partialDeepStrictEqual(await endedSetupFailure(), {
    commit: STARTING,
  });
});
