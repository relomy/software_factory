// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { strandedRunningRun, withEnvironment } from "./abandon-fixture.ts";
import { inspect } from "./status-inspection.ts";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { SAVED_AND_UNRECOGNIZED_STATUSES } from "./saved-status-fixture.ts";
import {
  arrayAt,
  readJson,
  readRecord,
  stringAt,
  valueAt,
} from "../scripts/test-support/json-reader.ts";

const tasksOf = (stdout: string): unknown[] =>
  arrayAt(readJson(stdout), "tasks");
const leasesOf = (output: unknown): unknown[] => arrayAt(output, "leases");
const leasePathName = (lease: unknown): string | undefined =>
  stringAt(lease, "path").split("/").pop();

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
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    const output = readJson(result.stdout);
    assert.equal(valueAt(output, "complete"), false);
    assert.equal(valueAt(output, "tasks", 0, "taskId"), "review");
    assert.equal(
      valueAt(output, "tasks", 0, "saved", "outcome"),
      "human-review",
    );
    assert.equal(valueAt(output, "tasks", 0, "group"), "Needs attention");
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
      { encoding: "utf8" },
    );
    assert.equal(missing.status, 0);
    assert.equal(valueAt(readJson(missing.stdout), "complete"), true);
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
      { encoding: "utf8" },
    );
    assert.equal(selected.status, 0);
    assert.deepEqual(
      tasksOf(selected.stdout).map((task) => valueAt(task, "taskId")),
      ["review"],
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
    { encoding: "utf8" },
  );
  assert.equal(missing.status, 0);
  assert.deepEqual(valueAt(readJson(missing.stdout), "tasks"), []);
  const invalid = spawnSync(
    process.execPath,
    ["coordinator/cli.ts", "status", "--unknown"],
    { encoding: "utf8" },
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
      }),
    );
    await writeFile(
      join(directory, "diagnostics", taskId, "coordinator-lifecycle.jsonl"),
      `${JSON.stringify({ taskId, runId: taskId, event: "run-started", at: "2026-01-01T00:00:00Z" })}\n${JSON.stringify({ taskId, runId: taskId, event: "run-ended", at: "2026-01-01T00:00:01Z" })}\n`,
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0);
    const task = readJson(result.stdout);
    assert.equal(valueAt(task, "tasks", 0, "runId"), taskId);
    assert.equal(valueAt(task, "tasks", 0, "saved", "outcome"), "complete");
    assert.equal(
      valueAt(task, "tasks", 0, "saved", "terminationReason"),
      "normal",
    );
    assert.equal(valueAt(task, "tasks", 0, "group"), "Needs attention");
    assert.ok(valueAt(task, "tasks", 0, "suggestedAbandon"));
    assert.equal(
      valueAt(task, "tasks", 0, "activity", "at"),
      "2026-01-01T00:00:01Z",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an Explore run that is still investigating is inspected from the record it saved", async (t) => {
  const f = await exploreFixture(t);
  assert.ok(f.args[2] !== undefined);
  const stateDirectory = join(f.args[2], "state");
  let during: { status: number | null; stdout: string } | undefined;
  // The investigation has no result yet: the record is the one the run itself saved on the way here.
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      during = spawnSync(
        process.execPath,
        [
          "coordinator/cli.ts",
          "status",
          "--state-dir",
          stateDirectory,
          "--json",
        ],
        { encoding: "utf8" },
      );
      throw new Error("end the run here");
    },
  });
  await main(f.args, f.dependencies);
  assert.ok(during !== undefined);
  const output = readJson(during.stdout);
  assert.deepEqual(valueAt(output, "errors"), []);
  assert.equal(during.status, 0);
  assert.equal(valueAt(output, "tasks", 0, "saved", "outcome"), null);
  assert.equal(valueAt(output, "tasks", 0, "saved", "terminationReason"), null);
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
        }),
      );
    const run = (extra: string[]) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.ts", "status", "--state-dir", directory, ...extra],
        { encoding: "utf8" },
      );
    const human = run([]);
    assert.equal(human.status, 0);
    assert.match(human.stdout, /2 recent outcomes omitted/);
    assert.doesNotMatch(human.stdout, /task-00/);
    const tasks = tasksOf(run(["--json"]).stdout);
    assert.equal(tasks.length, 12);
    assert.equal(valueAt(tasks, 0, "taskId"), "task-11");
    assert.equal(valueAt(tasks, -1, "taskId"), "task-00");
    assert.equal(valueAt(tasks, 0, "saved", "outcome"), "readiness-complete");
    assert.equal(valueAt(tasks, -1, "saved", "outcome"), "triage");
    assert.equal(
      tasks.every((task) => valueAt(task, "group") === "Recent outcomes"),
      true,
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
        JSON.stringify({ taskId: status, status, currentPhase: "finished" }),
      );
    const run = (extra: string[] = []) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.ts", "status", "--state-dir", directory, ...extra],
        { encoding: "utf8" },
      );
    const overview = run();
    assert.equal(overview.status, 0);
    assert.match(
      overview.stdout,
      /Needs attention:[\s\S]*human-review[\s\S]*Saved outcome requires human action/,
    );
    assert.match(
      overview.stdout,
      /Recent outcomes:[\s\S]*checks-failed[\s\S]*failed/,
    );
    assert.doesNotMatch(
      overview.stdout,
      /Correlated process start evidence|Matching lease is unavailable/,
    );
    for (const task of tasksOf(run(["--json"]).stdout)) {
      assert.equal(valueAt(task, "runId"), null);
      assert.equal(valueAt(task, "runProvenance"), "unknown");
      assert.equal(valueAt(task, "ownership", "confidence"), "unknown");
      const reasons = valueAt(task, "ownership", "reasons");
      assert.ok(Array.isArray(reasons));
      assert.match(reasons.join("; "), /Matching lease is unavailable/);
    }
    const detail = run(["--task-id", "human-review"]);
    assert.equal(detail.status, 0);
    assert.match(
      detail.stdout,
      /Correlated process start evidence is missing or ambiguous/,
    );
    assert.match(detail.stdout, /Matching lease is unavailable/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a saved end asks for human action, first in priority, for exactly needs-human and human-review", async () => {
  // The inspection reads only the saved record here: its directory has no diagnostics, the record names no evidence and
  // no lease is held, so no process is observed.
  const directory = join(tmpdir(), "factory-status-no-state");
  const tasks: Awaited<ReturnType<typeof inspect>>[] = [];
  for (const status of SAVED_AND_UNRECOGNIZED_STATUSES)
    tasks.push(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect one saved record at a time, as the status command does.
      await inspect({
        state: { taskId: status, status, currentPhase: "finished" },
        taskId: status,
        path: join(directory, `${status}.json`),
        digest: "0".repeat(64),
        directory,
        lease: null,
        leaseErrors: [],
        errors: [],
        observe: () => assert.fail("no process is observed without a lease"),
      }),
    );
  const humanAction = tasks
    .filter((task) =>
      task.reasons.includes("Saved outcome requires human action"),
    )
    .map((task) => task.taskId)
    .toSorted();
  assert.deepEqual(humanAction, ["human-review", "needs-human"]);
  const first = tasks
    .filter((task) => task.priority === 0)
    .map((task) => task.taskId)
    .toSorted();
  assert.deepEqual(first, ["human-review", "needs-human"]);
});

test("status reports every lease it finds, without the holder's token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await writeFile(
      join(directory, "repo-lease.o+one.lock"),
      JSON.stringify({ taskId: "a", pid: 11, token: "secret-token" }),
    );
    await writeFile(
      join(directory, "repo-lease.o+two.lock"),
      JSON.stringify({ taskId: "b", pid: 12, cleanupError: "kept" }),
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" },
    );
    const output = readJson(result.stdout);
    assert.deepEqual(
      leasesOf(output).map((lease) => [
        leasePathName(lease),
        valueAt(lease, "taskId"),
      ]),
      [
        ["repo-lease.o+one.lock", "a"],
        ["repo-lease.o+two.lock", "b"],
      ],
    );
    assert.equal(valueAt(output, "leases", 1, "cleanupError"), "kept");
    assert.doesNotMatch(result.stdout, /secret-token/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("status lists a lease it cannot read, beside the error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await writeFile(join(directory, "repo-lease.o+bad.lock"), "{not json");
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" },
    );
    const output = readJson(result.stdout);
    assert.deepEqual(leasesOf(output).map(leasePathName), [
      "repo-lease.o+bad.lock",
    ]);
    assert.equal(valueAt(output, "complete"), false);
    assert.equal(valueAt(output, "errors", 0, "scope"), "lease");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unreadable repository lease marks incomplete only that repository's tasks and those with no known repository", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await writeFile(join(directory, "repo-lease.o+bad.lock"), "{not json");
    await Promise.all(
      (
        [
          ["bad", { repo: "O/Bad", issue: 1 }],
          ["good", { repo: "o/good", issue: 2 }],
          ["unknown", undefined],
        ] as const
      ).map(async ([taskId, sourceAssociation]) =>
        writeFile(
          join(directory, `${taskId}.json`),
          JSON.stringify({
            taskId,
            status: "human-review",
            currentPhase: "finished",
            sourceAssociation,
          }),
        ),
      ),
    );
    const output = readJson(
      spawnSync(
        process.execPath,
        ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
        { encoding: "utf8" },
      ).stdout,
    );
    const incomplete = arrayAt(output, "tasks")
      .filter((task) => {
        const reasons = valueAt(task, "reasons");
        return (
          Array.isArray(reasons) &&
          reasons.includes("Inspection is incomplete for this task")
        );
      })
      .map((task) => valueAt(task, "taskId"))
      .toSorted();
    assert.deepEqual(incomplete, ["bad", "unknown"]);
    assert.equal(valueAt(output, "complete"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unreadable whole-directory lease marks every task incomplete", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-status-"));
  try {
    await writeFile(join(directory, "active-task.lock"), "{not json");
    await writeFile(
      join(directory, "good.json"),
      JSON.stringify({
        taskId: "good",
        status: "human-review",
        currentPhase: "finished",
        sourceAssociation: { repo: "o/good", issue: 2 },
      }),
    );
    const reasons = valueAt(
      tasksOf(
        spawnSync(
          process.execPath,
          ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
          { encoding: "utf8" },
        ).stdout,
      ),
      0,
      "reasons",
    );
    assert.ok(Array.isArray(reasons));
    assert.ok(reasons.includes("Inspection is incomplete for this task"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("status lists a saved record whose fields have the wrong type as an error, not as a task", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const record = readRecord(await readFile(path, "utf8"));
    await rm(path);
    const saved = {
      "wrong-status": { ...record, taskId: "wrong-status", status: 3 },
      "wrong-events": { ...record, taskId: "wrong-events", events: {} },
      "wrong-history": { ...record, taskId: "wrong-history", history: "text" },
      "wrong-repository": {
        ...record,
        taskId: "wrong-repository",
        runRepository: "x",
      },
      "wrong-publication": {
        ...record,
        taskId: "wrong-publication",
        publication: [],
      },
      "not-an-object": [],
    };
    for (const [name, contents] of Object.entries(saved))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Write the fixtures one by one.
      await writeFile(
        join(environment.stateDirectory, `${name}.json`),
        JSON.stringify(contents),
      );
    const result = spawnSync(
      process.execPath,
      [
        "coordinator/cli.ts",
        "status",
        "--state-dir",
        environment.stateDirectory,
        "--json",
      ],
      { encoding: "utf8" },
    );
    const output = readJson(result.stdout);
    assert.deepEqual(tasksOf(result.stdout), []);
    assert.equal(valueAt(output, "complete"), false);
    const errors = arrayAt(output, "errors");
    assert.equal(errors.length, Object.keys(saved).length);
    for (const error of errors)
      assert.equal(
        stringAt(error, "message"),
        "Cannot read or parse existing evidence",
      );
  }));
