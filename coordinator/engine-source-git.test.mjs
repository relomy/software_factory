import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { buildRunReport } from "./report.mjs";
import { task, coordinatorIdentity } from "./engine-fixtures.mjs";

test("a source git change ends the run failed with the diff in state and report", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-test-")
  );
  const changes = ["refs/heads/main: aaa -> bbb", 'HEAD: "x" -> "y"'];
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: changes,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /source git data changed/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.deepEqual(saved.sourceGitChanges, changes);
    assert.match(
      buildRunReport(saved),
      /Source repository git changes[\s\S]*- refs\/heads\/main: aaa -> bbb[\s\S]*- HEAD: "x" -> "y"/
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("informational source git notes are recorded in state and the report without failing the run", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-notes-test-")
  );
  const note = "refs/remotes/origin/main: aaa -> bbb";
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase, context) {
            await context.recordSourceGitNotes([note]);
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /later failure/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.sourceGitInformational, [note]);
    assert.equal(saved.sourceGitChanges, undefined);
    assert.match(
      buildRunReport(saved),
      /Remote-tracking refs changed[\s\S]*- refs\/remotes\/origin\/main: aaa -> bbb/
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a source git change set longer than the preview is stored in full as run evidence, and the state and report keep a preview and a pointer", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-full-test-")
  );
  const changes = Array.from(
    { length: 25 },
    (_, i) => `packed-refs: + ${String(i).padStart(40, "0")} refs/tags/t${i}`
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: changes,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity }
      ),
      /source git data changed/
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    assert.deepEqual(saved.sourceGitChanges, changes.slice(0, 10));
    assert.equal(saved.sourceGitDiff.lines, 25);
    const stored = JSON.parse(
      await readFile(join(stateDirectory, saved.sourceGitDiff.path), "utf8")
    );
    assert.deepEqual(stored.changes, changes);
    // The failed phase lists it with its other evidence, which the CLI prints.
    assert.ok(
      saved.history
        .at(-1)
        .evidence.some((item) => item.path === saved.sourceGitDiff.path)
    );
    const report = buildRunReport(saved);
    assert.match(report, /15 more lines/);
    assert.match(report, new RegExp(saved.sourceGitDiff.path));
    assert.doesNotMatch(report, /refs\/tags\/t24/);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
