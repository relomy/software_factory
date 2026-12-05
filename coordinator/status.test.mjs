import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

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
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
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
        "coordinator/cli.ts",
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
        "coordinator/cli.ts",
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
      "coordinator/cli.ts",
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
    ["coordinator/cli.ts", "status", "--unknown"],
    { encoding: "utf8" }
  );
  assert.equal(invalid.status, 2);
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
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0);
    const task = JSON.parse(result.stdout).tasks[0];
    assert.equal(task.runId, taskId);
    assert.equal(task.saved.outcome, "complete");
    assert.equal(task.saved.terminationReason, "normal");
    assert.equal(task.group, "Needs attention");
    assert.ok(task.suggestedAbandon);
    assert.equal(task.activity.at, "2026-01-01T00:00:01Z");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("orders and limits terminal outcomes while retaining all JSON results", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    for (let i = 0; i < 12; i++)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(directory, `task-${String(i).padStart(2, "0")}.json`),
        JSON.stringify({
          taskId: `task-${String(i).padStart(2, "0")}`,
          status: i % 2 === 0 ? "triage" : "readiness-complete",
          startedAt:
            i === 0 ? null : `2026-01-${String(i).padStart(2, "0")}T00:00:00Z`,
        })
      );
    const run = (extra) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.ts", "status", "--state-dir", directory, ...extra],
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
    assert.equal(tasks[0].saved.outcome, "readiness-complete");
    assert.equal(tasks.at(-1).saved.outcome, "triage");
    assert.equal(
      tasks.every((task) => task.group === "Recent outcomes"),
      true
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("terminal outcomes keep missing ownership evidence in detail without crowding the overview", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    for (const status of ["human-review", "failed", "checks-failed"])
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(directory, `${status}.json`),
        JSON.stringify({ taskId: status, status, currentPhase: "finished" })
      );
    const run = (extra = []) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.ts", "status", "--state-dir", directory, ...extra],
        { encoding: "utf8" }
      );
    const overview = run();
    assert.equal(overview.status, 0);
    assert.match(
      overview.stdout,
      /Needs attention:[\s\S]*human-review[\s\S]*Saved outcome requires human action/
    );
    assert.match(
      overview.stdout,
      /Recent outcomes:[\s\S]*checks-failed[\s\S]*failed/
    );
    assert.doesNotMatch(
      overview.stdout,
      /Correlated process start evidence|Matching lease is unavailable/
    );
    const json = JSON.parse(run(["--json"]).stdout);
    for (const task of json.tasks) {
      assert.equal(task.runId, null);
      assert.equal(task.runProvenance, "unknown");
      assert.equal(task.ownership.confidence, "unknown");
      assert.match(
        task.ownership.reasons.join("; "),
        /Matching lease is unavailable/
      );
    }
    const detail = run(["--task-id", "human-review"]);
    assert.equal(detail.status, 0);
    assert.match(
      detail.stdout,
      /Correlated process start evidence is missing or ambiguous/
    );
    assert.match(detail.stdout, /Matching lease is unavailable/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a saved end asks for human action, first in priority, for exactly needs-human and human-review", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    // Every status a saved record can hold, and one this code does not know.
    const statuses = [
      "running",
      "published",
      "human-review",
      "needs-human",
      "checks-failed",
      "failed",
      "triage",
      "readiness-complete",
      "not-a-status",
    ];
    for (const status of statuses)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(
        join(directory, `${status}.json`),
        JSON.stringify({ taskId: status, status, currentPhase: "finished" })
      );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" }
    );
    const { tasks } = JSON.parse(result.stdout);
    assert.deepEqual(
      tasks.map((task) => task.taskId).toSorted(),
      statuses.toSorted()
    );
    const humanAction = tasks
      .filter((task) =>
        task.reasons.includes("Saved outcome requires human action")
      )
      .map((task) => task.taskId)
      .toSorted();
    assert.deepEqual(humanAction, ["human-review", "needs-human"]);
    const first = tasks
      .filter((task) => task.priority === 0)
      .map((task) => task.taskId)
      .toSorted();
    assert.deepEqual(first, ["human-review", "needs-human"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
