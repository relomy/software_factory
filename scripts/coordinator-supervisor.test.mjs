import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSupervised } from "./coordinator-supervisor.mjs";

test("supervisor captures full child output and the real child exit code", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-fixture-"));
  try {
    const logDirectory = join(root, "private", "run");
    const record = await runSupervised({
      command: process.execPath,
      args: [
        "-e",
        'process.stdout.write("full stdout\\n"); process.stderr.write("full stderr\\n"); process.exit(7);',
      ],
      cwd: root,
      logDirectory,
      runId: "exit-fixture",
      metadata: { taskId: "fixture-task" },
    });

    assert.equal(record.exitCode, 7);
    assert.equal(record.signal, null);
    assert.equal(record.taskId, "fixture-task");
    assert.match(await readFile(record.stdoutPath, "utf8"), /full stdout/);
    assert.match(await readFile(record.stderrPath, "utf8"), /full stderr/);
    const events = (await readFile(record.eventsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map(({ event }) => event),
      ["child-started", "child-exit"]
    );
    assert.equal(events[1].exitCode, 7);
    assert.equal(events[0].childPid, record.childPid);
    assert.equal((await stat(logDirectory)).mode & 0o777, 0o700);
    for (const path of [
      record.stdoutPath,
      record.stderrPath,
      record.eventsPath,
      join(logDirectory, "coordinator-exit-fixture.exit.json"),
    ])
      assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supervisor captures a child terminated by signal", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-signal-"));
  try {
    const record = await runSupervised({
      command: process.execPath,
      args: ["-e", 'process.kill(process.pid, "SIGTERM");'],
      cwd: root,
      logDirectory: join(root, "logs"),
      runId: "signal-fixture",
    });

    assert.equal(record.exitCode, null);
    assert.equal(record.signal, "SIGTERM");
    const persisted = JSON.parse(await readFile(recordPath(record), "utf8"));
    assert.equal(persisted.signal, "SIGTERM");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function recordPath(record) {
  return record.eventsPath.replace(/\.events\.jsonl$/, ".exit.json");
}
