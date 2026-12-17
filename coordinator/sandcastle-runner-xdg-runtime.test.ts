import assert from "node:assert/strict";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";

test("the XDG runtime directory is created owner-only under a permissive umask, on first open and on a reopen of a run that predates it", async () => {
  const noModel = async () => {
    throw new Error("the model must not run");
  };
  const harness = await agentPhaseHarness(noModel);
  const previous = process.umask(0);
  try {
    await harness.runner.open();
    const directory = join(harness.runtimeDirectory, "xdg-runtime");
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    // A run opened before this change has its runtime directory but not the new one. A closed runner cannot open
    // again, so each reopen is a new runner over the same runtime directory.
    const reopened = await agentPhaseHarness(noModel, {
      runtimeDirectory: harness.runtimeDirectory,
    });
    await rm(directory, { recursive: true });
    await reopened.runner.open();
    await reopened.cleanup();
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    // A directory loosened since the last open is tightened again.
    const loosened = await agentPhaseHarness(noModel, {
      runtimeDirectory: harness.runtimeDirectory,
    });
    await rm(directory, { recursive: true });
    await mkdir(directory, { mode: 0o777 });
    await loosened.runner.open();
    await loosened.cleanup();
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
  } finally {
    process.umask(previous);
    await harness.cleanup();
  }
});
