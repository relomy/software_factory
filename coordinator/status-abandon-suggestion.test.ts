import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  arrayAt,
  readJson,
  recordAt,
  stringsAt,
  valueAt,
} from "../scripts/test-support/json-reader.ts";

test("status suggestion can retire a stranded execution without invented evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory status ' quote-"));
  try {
    const path = join(directory, "task.json");
    await writeFile(
      path,
      JSON.stringify({ taskId: "task", status: "running" }),
    );
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["coordinator/cli.ts", ...args], {
        encoding: "utf8",
      });
    const status = readJson(
      run(["status", "--state-dir", directory, "--json"]).stdout,
    );
    const args = stringsAt(status, "tasks", 0, "suggestedAbandon", "args");
    assert.equal(run(args).status, 1);
    args[args.indexOf("--reason") + 1] = "work stopped";
    assert.equal(run(args).status, 0);
    const event = valueAt(readJson(await readFile(path, "utf8")), "events", -1);
    assert.equal(valueAt(event, "reason"), "work stopped");
    assert.equal(
      Object.hasOwn(recordAt(event, "attestation"), "evidence"),
      false,
    );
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
      JSON.stringify({ taskId: "task", status: "running" }),
    );
    const status = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory],
      { encoding: "utf8" },
    );
    const command = status.stdout
      .match(/    Abandon: (.*)/)![1]!
      .replace("<why this execution is stranded>", "work stopped");
    const result = spawnSync(
      "sh",
      ["-c", `${command} --evidence ' log reference: operator’s note '`],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const event = valueAt(readJson(await readFile(path, "utf8")), "events", -1);
    assert.equal(
      valueAt(event, "attestation", "evidence"),
      " log reference: operator’s note ",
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
    const run = (args: string[]) =>
      spawnSync(process.execPath, ["coordinator/cli.ts", ...args], {
        encoding: "utf8",
      });
    const tasks = arrayAt(
      readJson(run(["status", "--state-dir", directory, "--json"]).stdout),
      "tasks",
    );
    const get = (id: string) => {
      const task = tasks.find(
        (candidate) => valueAt(candidate, "taskId") === id,
      );
      assert.ok(task, `status lists no task ${id}`);
      return valueAt(task, "suggestedAbandon");
    };
    assert.equal(valueAt(get("running"), "args", -1), "run-1");
    assert.equal(valueAt(get("explore"), "args", -1), "explore");
    assert.equal(get("resolved"), undefined);
    assert.equal(get("corrupt"), undefined);
    assert.equal(get("conflicting"), undefined);
    const args = stringsAt(get("running"), "args");
    args[args.indexOf("--reason") + 1] = "stopped";
    await writeFile(
      join(directory, "running.json"),
      JSON.stringify({ ...records.running, changed: true }),
    );
    assert.match(run(args).stderr, /changed since it was inspected/);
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
    const run = (extra: string[]) =>
      spawnSync(
        process.execPath,
        ["coordinator/cli.ts", "status", "--state-dir", directory, ...extra],
        { encoding: "utf8" },
      );
    const result = run(["--json"]);
    assert.equal(result.status, 0);
    const output = readJson(result.stdout);
    assert.equal(valueAt(output, "complete"), true);
    assert.deepEqual(valueAt(output, "errors"), []);
    assert.equal(arrayAt(output, "tasks").length, 1);
    const task = valueAt(output, "tasks", 0);
    assert.equal(valueAt(task, "saved", "outcome"), "checks-failed");
    assert.equal(valueAt(task, "saved", "phase"), "checks");
    assert.equal(valueAt(task, "group"), "Recent outcomes");
    assert.equal(valueAt(task, "statePath"), statePath);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(recordAt(task, "prerequisites")).map(([name, value]) => [
          name,
          valueAt(value, "assessment"),
        ]),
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
      },
    );
    assert.equal(
      valueAt(task, "prerequisites", "savedHead", "path"),
      statePath,
    );
    assert.equal(
      valueAt(task, "prerequisites", "repositoryIntegrity", "path"),
      null,
    );
    assert.equal(valueAt(task, "evidencePaths", 1, "path"), evidencePath);
    assert.doesNotMatch(result.stdout, /private check output|safe to resume/);
    const detail = run(["--task-id", "checks"]);
    assert.equal(detail.status, 0);
    assert.match(
      detail.stdout,
      /savedHead: present \(source .*checks\.json; Object availability is not checked\)/,
    );
    assert.match(
      detail.stdout,
      /repositoryIntegrity: cannot assess \(source none; Repository scans are not performed\)/,
    );
    assert.deepEqual(await readdir(directory), before);
    assert.equal(await readFile(statePath, "utf8"), saved);
    assert.equal(await readFile(evidencePath, "utf8"), "private check output");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
