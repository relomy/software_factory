import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { main } from "./cli.mjs";

test("status reports saved outcomes, attention, filtering and incomplete inspection without writing state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    const path = join(directory, "review.json");
    const saved = JSON.stringify({
      taskId: "review",
      status: "human-review",
      currentPhase: "finished",
    });
    await writeFile(path, saved);
    await writeFile(join(directory, "broken.json"), "not json secret");
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.mjs", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.complete, false);
    assert.equal(output.tasks[0].taskId, "review");
    assert.equal(output.tasks[0].saved.outcome, "human-review");
    assert.equal(output.tasks[0].group, "Needs attention");
    assert.doesNotMatch(result.stdout + result.stderr, /not json secret/);
    assert.equal(await readFile(path, "utf8"), saved);
    const missing = spawnSync(
      process.execPath,
      [
        "coordinator/cli.mjs",
        "status",
        "--state-dir",
        directory,
        "--task-id",
        "absent",
        "--json",
      ],
      { encoding: "utf8" }
    );
    assert.equal(missing.status, 0);
    assert.equal(JSON.parse(missing.stdout).complete, true);
    const selected = spawnSync(
      process.execPath,
      [
        "coordinator/cli.mjs",
        "status",
        "--state-dir",
        directory,
        "--task-id",
        "review",
        "--json",
      ],
      { encoding: "utf8" }
    );
    assert.equal(selected.status, 0);
    assert.deepEqual(
      JSON.parse(selected.stdout).tasks.map((task) => task.taskId),
      ["review"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing directory and invalid arguments have distinct exit codes", () => {
  const missing = spawnSync(
    process.execPath,
    [
      "coordinator/cli.mjs",
      "status",
      "--state-dir",
      join(tmpdir(), "nonexistent-factory-status-fixture"),
      "--json",
    ],
    { encoding: "utf8" }
  );
  assert.equal(missing.status, 0);
  assert.deepEqual(JSON.parse(missing.stdout).tasks, []);
  const invalid = spawnSync(
    process.execPath,
    ["coordinator/cli.mjs", "status", "--unknown"],
    { encoding: "utf8" }
  );
  assert.equal(invalid.status, 2);
});

test("correlates ownership to the selected run and preserves contradictory evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await mkdir(join(directory, "diagnostics", "task"), { recursive: true });
    await writeFile(
      join(directory, "task.json"),
      JSON.stringify({
        taskId: "task",
        status: "running",
        currentPhase: "checks",
        diagnosticsRunIds: ["old", "new"],
        events: [
          { type: "diagnostics-linked", runId: "old" },
          { type: "diagnostics-linked", runId: "new" },
        ],
      })
    );
    await writeFile(
      join(directory, "active-task.lock"),
      JSON.stringify({
        taskId: "task",
        pid: 123,
        acquiredAt: "2026-01-01T00:00:03Z",
        token: "secret-token",
      })
    );
    await writeFile(
      join(directory, "diagnostics", "task", "coordinator-lifecycle.jsonl"),
      [
        JSON.stringify({
          taskId: "task",
          runId: "new",
          event: "run-started",
          pid: 123,
          at: "2026-01-01T00:00:02Z",
        }),
        JSON.stringify({
          taskId: "task",
          runId: "old",
          event: "run-started",
          pid: 456,
          at: "2027-01-01T00:00:00Z",
        }),
      ].join("\n")
    );
    const output = [];
    const original = console.log;
    console.log = (line) => output.push(line);
    try {
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: true,
            startedAt: "2026-01-01T00:00:00Z",
          }),
        }),
        0
      );
      const task = JSON.parse(output.pop()).tasks[0];
      assert.equal(task.runId, "new");
      assert.equal(task.group, "Potentially in flight");
      assert.equal(task.ownership.confidence, "corroborated");
      assert.equal(task.activity.at, "2026-01-01T00:00:02Z");
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: null,
            startedAt: "2026-01-01T00:00:00Z",
          }),
        }),
        0
      );
      const unobserved = JSON.parse(output.pop()).tasks[0];
      assert.equal(unobserved.group, "Needs attention");
      assert.equal(unobserved.ownership.confidence, "unknown");
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: true,
            startedAt: "2026-01-02T00:00:00Z",
          }),
        }),
        0
      );
      const raw = output.pop();
      const reused = JSON.parse(raw).tasks[0];
      assert.equal(reused.group, "Needs attention");
      assert.equal(reused.ownership.confidence, "contradictory");
      assert.doesNotMatch(raw, /secret-token/);
      await writeFile(
        join(directory, "diagnostics", "task", "coordinator-lifecycle.jsonl"),
        [
          JSON.stringify({
            taskId: "task",
            runId: "new",
            event: "run-started",
            pid: 123,
            at: "2026-01-01T00:00:02Z",
          }),
          JSON.stringify({
            taskId: "task",
            runId: "new",
            event: "run-ended",
            pid: 123,
            at: "2026-01-01T00:00:04Z",
          }),
        ].join("\n")
      );
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: true,
            startedAt: "2026-01-01T00:00:00Z",
          }),
        }),
        0
      );
      assert.equal(
        JSON.parse(output.pop()).tasks[0].ownership.confidence,
        "contradictory"
      );
    } finally {
      console.log = original;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("partial diagnostics retain valid activity and lease errors mark affected tasks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await mkdir(join(directory, "diagnostics", "task"), { recursive: true });
    await writeFile(
      join(directory, "task.json"),
      JSON.stringify({
        taskId: "task",
        status: "readiness-complete",
        diagnosticsRunIds: ["run"],
        events: [{ type: "diagnostics-linked", runId: "run" }],
      })
    );
    await writeFile(join(directory, "active-task.lock"), "invalid lease");
    await writeFile(
      join(directory, "diagnostics", "task", "coordinator-lifecycle.jsonl"),
      `${JSON.stringify({ taskId: "task", runId: "run", event: "run-started", at: "2026-01-01T00:00:00Z" })}\ninvalid line\n`
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.mjs", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.tasks[0].activity.at, "2026-01-01T00:00:00Z");
    assert.equal(output.tasks[0].group, "Needs attention");
    assert.match(
      output.tasks[0].reasons.join("; "),
      /Inspection is incomplete/
    );
    assert.equal(output.tasks[0].errors.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("completed Explore state retains its explicit run and saved outcome", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    const taskId = "explore-123";
    await mkdir(join(directory, "diagnostics", taskId), { recursive: true });
    await writeFile(
      join(directory, `${taskId}.json`),
      JSON.stringify({
        taskId,
        runId: taskId,
        kind: "explore",
        investigationOutcome: "complete",
        terminationReason: "normal",
      })
    );
    await writeFile(
      join(directory, "diagnostics", taskId, "coordinator-lifecycle.jsonl"),
      `${JSON.stringify({ taskId, runId: taskId, event: "run-started", at: "2026-01-01T00:00:00Z" })}\n${JSON.stringify({ taskId, runId: taskId, event: "run-ended", at: "2026-01-01T00:00:01Z" })}\n`
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.mjs", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0);
    const task = JSON.parse(result.stdout).tasks[0];
    assert.equal(task.runId, taskId);
    assert.equal(task.saved.outcome, "complete");
    assert.equal(task.saved.terminationReason, "normal");
    assert.equal(task.group, "Recent outcomes");
    assert.equal(task.activity.at, "2026-01-01T00:00:01Z");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("orders and limits terminal outcomes while retaining all JSON results", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    for (let i = 0; i < 12; i++)
      await writeFile(
        join(directory, `task-${String(i).padStart(2, "0")}.json`),
        JSON.stringify({
          taskId: `task-${String(i).padStart(2, "0")}`,
          status: "readiness-complete",
          startedAt:
            i === 0 ? null : `2026-01-${String(i).padStart(2, "0")}T00:00:00Z`,
        })
      );
    const run = (extra) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.mjs", "status", "--state-dir", directory, ...extra],
        { encoding: "utf8" }
      );
    const human = run([]);
    assert.equal(human.status, 0);
    assert.match(human.stdout, /2 recent outcomes omitted/);
    assert.doesNotMatch(human.stdout, /task-00/);
    const tasks = JSON.parse(run(["--json"]).stdout).tasks;
    assert.equal(tasks.length, 12);
    assert.equal(tasks[0].taskId, "task-11");
    assert.equal(tasks.at(-1).taskId, "task-00");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
