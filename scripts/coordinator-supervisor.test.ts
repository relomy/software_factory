import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readJson, valueAt } from "./test-support/json-reader.ts";
import {
  runSupervised,
  type SupervisedRun,
  type SupervisorRecord,
} from "./coordinator-supervisor.ts";

test("supervisor captures full child output and the real child exit code", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-fixture-"));
  try {
    const logDirectory = join(root, "private", "run");
    const record = await runSupervised({
      command: process.execPath,
      args: [
        "-e",
        'process.stdout.write("full stdout\\n" + process.env.SUPERVISOR_FIXTURE_PATH + "\\n"); process.stderr.write("full stderr\\n"); process.exit(7);',
      ],
      cwd: root,
      logDirectory,
      runId: "exit-fixture",
      env: { SUPERVISOR_FIXTURE_PATH: "/opt/homebrew/bin:/usr/bin" },
      metadata: { taskId: "fixture-task" },
    });

    assert.equal(record.exitCode, 7);
    assert.equal(record.signal, null);
    assert.equal(record.taskId, "fixture-task");
    const stdout = await readFile(record.stdoutPath, "utf8");
    assert.match(stdout, /full stdout/);
    assert.match(stdout, /\/opt\/homebrew\/bin:\/usr\/bin/);
    assert.match(await readFile(record.stderrPath, "utf8"), /full stderr/);
    const events = (await readFile(record.eventsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map(({ event }) => event),
      ["child-started", "child-exit"],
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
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
    const persisted = readJson(await readFile(recordPath(record), "utf8"));
    assert.equal(valueAt(persisted, "signal"), "SIGTERM");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supervisor writes a terminal record when the command cannot be spawned", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-spawn-error-"));
  try {
    const run = runSupervised({
      command: join(root, "missing-command"),
      cwd: root,
      logDirectory: join(root, "logs"),
      runId: "spawn-error-fixture",
    });
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("supervisor did not settle")), 1000),
    );
    const record = await Promise.race([run, timeout]);

    assert.equal(record.exitCode, null);
    assert.equal(record.signal, null);
    assert.equal(record.spawnError!.code, "ENOENT");
    assert.deepEqual(
      JSON.parse(
        await readFile(
          record.eventsPath.replace(/\.events\.jsonl$/, ".exit.json"),
          "utf8",
        ),
      ),
      record,
    );
    const events = (await readFile(record.eventsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map(({ event }) => event),
      ["child-started", "child-spawn-error"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supervisor CLI returns the child exit status", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-cli-exit-"));
  try {
    const result = await runSupervisorCli(root, {
      command: process.execPath,
      args: ["-e", "process.exit(7)"],
      runId: "cli-exit-fixture",
    });
    assert.equal(result.status, 7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supervisor CLI maps a child signal to the conventional exit status", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-cli-signal-"));
  try {
    const result = await runSupervisorCli(root, {
      command: process.execPath,
      args: ["-e", 'process.kill(process.pid, "SIGTERM")'],
      runId: "cli-signal-fixture",
    });
    assert.equal(result.status, 143);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supervisor CLI fails when the child could not be spawned", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-supervisor-cli-spawn-"));
  try {
    const result = await runSupervisorCli(root, {
      command: join(root, "missing-command"),
      runId: "cli-spawn-fixture",
    });
    assert.equal(result.status, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function runSupervisorCli(root: string, config: Partial<SupervisedRun>) {
  const configPath = join(root, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({ ...config, cwd: root, logDirectory: join(root, "logs") }),
  );
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./coordinator-supervisor.ts", import.meta.url)),
      configPath,
    ],
    { encoding: "utf8" },
  );
}

function recordPath(record: SupervisorRecord) {
  return record.eventsPath.replace(/\.events\.jsonl$/, ".exit.json");
}
