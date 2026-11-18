import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { main } from "./cli.mjs";

test("status suggestion can retire a stranded execution without invented evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory status ' quote-"));
  try {
    const path = join(directory, "task.json");
    await writeFile(
      path,
      JSON.stringify({ taskId: "task", status: "running" })
    );
    const run = (args) =>
      spawnSync(process.execPath, ["coordinator/cli.mjs", ...args], {
        encoding: "utf8",
      });
    const status = JSON.parse(
      run(["status", "--state-dir", directory, "--json"]).stdout
    );
    const args = status.tasks[0].suggestedAbandon.args;
    assert.equal(run(args).status, 1);
    args[args.indexOf("--reason") + 1] = "work stopped";
    assert.equal(run(args).status, 0);
    const event = JSON.parse(await readFile(path, "utf8")).events.at(-1);
    assert.equal(event.reason, "work stopped");
    assert.equal(Object.hasOwn(event.attestation, "evidence"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("printed command survives shell parsing and preserves supplied evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory status ' quote-"));
  try {
    const path = join(directory, "task.json");
    await writeFile(
      path,
      JSON.stringify({ taskId: "task", status: "running" })
    );
    const status = spawnSync(
      process.execPath,
      ["coordinator/cli.mjs", "status", "--state-dir", directory],
      { encoding: "utf8" }
    );
    const command = status.stdout
      .match(/    Abandon: (.*)/)[1]
      .replace("<why this execution is stranded>", "work stopped");
    const result = spawnSync(
      "sh",
      ["-c", `${command} --evidence ' log reference: operator’s note '`],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr);
    const event = JSON.parse(await readFile(path, "utf8")).events.at(-1);
    assert.equal(
      event.attestation.evidence,
      " log reference: operator’s note "
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suggestions bind the selected record and exclude resolved or corrupt records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    const records = {
      running: {
        taskId: "running",
        status: "running",
        diagnosticsRunIds: ["run-1"],
        events: [{ type: "diagnostics-linked", runId: "run-1" }],
      },
      explore: {
        taskId: "explore",
        kind: "explore",
        runId: "explore",
        terminationReason: null,
      },
      resolved: { taskId: "resolved", status: "failed" },
      conflicting: {
        taskId: "conflicting",
        status: "running",
        diagnosticsRunIds: ["one"],
        events: [{ type: "diagnostics-linked", runId: "two" }],
      },
      corrupt: {
        taskId: "corrupt",
        kind: "explore",
        runId: "other",
        terminationReason: null,
      },
    };
    for (const [id, state] of Object.entries(records))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(join(directory, `${id}.json`), JSON.stringify(state));
    const run = (args) =>
      spawnSync(process.execPath, ["coordinator/cli.mjs", ...args], {
        encoding: "utf8",
      });
    const tasks = JSON.parse(
      run(["status", "--state-dir", directory, "--json"]).stdout
    ).tasks;
    const get = (id) =>
      tasks.find((task) => task.taskId === id).suggestedAbandon;
    assert.equal(get("running").args.at(-1), "run-1");
    assert.equal(get("explore").args.at(-1), "explore");
    assert.equal(get("resolved"), undefined);
    assert.equal(get("corrupt"), undefined);
    assert.equal(get("conflicting"), undefined);
    const args = get("running").args;
    args[args.indexOf("--reason") + 1] = "stopped";
    await writeFile(
      join(directory, "running.json"),
      JSON.stringify({ ...records.running, changed: true })
    );
    assert.match(run(args).stderr, /changed since it was inspected/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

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
        ["coordinator/cli.mjs", "status", "--state-dir", directory, ...extra],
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

test("nonterminal uncertainty and terminal identity contradictions remain visible", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await mkdir(join(directory, "diagnostics", "failed"), { recursive: true });
    await writeFile(
      join(directory, "running.json"),
      JSON.stringify({ taskId: "running", status: "running" })
    );
    await writeFile(
      join(directory, "failed.json"),
      JSON.stringify({
        taskId: "failed",
        status: "failed",
        diagnosticsRunIds: ["run-1"],
        events: [{ type: "diagnostics-linked", runId: "run-1" }],
      })
    );
    await writeFile(
      join(directory, "active-task.lock"),
      JSON.stringify({ taskId: "failed", pid: 2 })
    );
    await writeFile(
      join(directory, "diagnostics", "failed", "coordinator-lifecycle.jsonl"),
      `${JSON.stringify({ taskId: "failed", runId: "run-1", event: "run-started", pid: 1, at: "2026-01-01T00:00:00Z" })}\n`
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.mjs", "status", "--state-dir", directory],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0);
    assert.match(
      result.stdout,
      /running[\s\S]*Nonterminal ownership is uncertain or contradictory/
    );
    assert.match(
      result.stdout,
      /failed[\s\S]*Lease and diagnostics identify different processes/
    );
    assert.doesNotMatch(result.stdout, /Recent outcomes:/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("JSON and detail retain recovery assessments while inspection leaves evidence unchanged", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    const statePath = join(directory, "checks.json");
    const evidencePath = join(directory, "check-output.txt");
    const saved = JSON.stringify({
      taskId: "checks",
      status: "checks-failed",
      currentPhase: "checks",
      currentHead: "abc123",
      coordinatorIdentity: { version: "saved" },
      executionConfig: { checkCommands: ["npm test"] },
      history: [
        {
          phase: "checks",
          status: "completed",
          result: { result: "failed" },
          evidence: [{ path: "check-output.txt" }],
        },
      ],
    });
    await writeFile(statePath, saved);
    await writeFile(evidencePath, "private check output");
    const before = await readdir(directory);
    const run = (extra) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.mjs", "status", "--state-dir", directory, ...extra],
        { encoding: "utf8" }
      );
    const result = run(["--json"]);
    assert.equal(result.status, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.complete, true);
    assert.deepEqual(output.errors, []);
    assert.equal(output.tasks.length, 1);
    const task = output.tasks[0];
    assert.equal(task.saved.outcome, "checks-failed");
    assert.equal(task.saved.phase, "checks");
    assert.equal(task.group, "Recent outcomes");
    assert.equal(task.statePath, statePath);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(task.prerequisites).map(([name, value]) => [
          name,
          value.assessment,
        ])
      ),
      {
        savedState: "present",
        savedChecksFailure: "present",
        failedCheckAttempt: "present",
        savedHead: "present",
        taskIdentity: "missing",
        coordinatorIdentity: "present",
        executionConfiguration: "present",
        repositoryIntegrity: "cannot assess",
      }
    );
    assert.equal(task.prerequisites.savedHead.path, statePath);
    assert.equal(task.prerequisites.repositoryIntegrity.path, null);
    assert.equal(task.evidencePaths[1].path, evidencePath);
    assert.doesNotMatch(result.stdout, /private check output|safe to resume/);
    const detail = run(["--task-id", "checks"]);
    assert.equal(detail.status, 0);
    assert.match(
      detail.stdout,
      /savedHead: present \(source .*checks\.json; Object availability is not checked\)/
    );
    assert.match(
      detail.stdout,
      /repositoryIntegrity: cannot assess \(source none; Repository scans are not performed\)/
    );
    assert.deepEqual(await readdir(directory), before);
    assert.equal(await readFile(statePath, "utf8"), saved);
    assert.equal(await readFile(evidencePath, "utf8"), "private check output");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
