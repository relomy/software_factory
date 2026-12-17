import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { main } from "./cli.ts";

// The fields of the `status --json` report these tests read.
interface StatusOutput {
  tasks: {
    runId?: string;
    group: string;
    ownership: { confidence: string };
    activity: { at: string };
    reasons: string[];
    errors: unknown[];
  }[];
}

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
      }),
    );
    await writeFile(
      join(directory, "active-task.lock"),
      JSON.stringify({
        taskId: "task",
        pid: 123,
        acquiredAt: "2026-01-01T00:00:03Z",
        token: "secret-token",
      }),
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
      ].join("\n"),
    );
    const output: string[] = [];
    const original = console.log;
    console.log = (line: string) => output.push(line);
    try {
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: true,
            startedAt: "2026-01-01T00:00:00Z",
          }),
        }),
        0,
      );
      const task = (JSON.parse(output.pop()!) as StatusOutput).tasks[0]!;
      assert.equal(task.runId, "new");
      assert.equal(task.group, "Potentially in flight");
      assert.equal(task.ownership.confidence, "corroborated");
      assert.equal(task.activity.at, "2026-01-01T00:00:02Z");
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          // @ts-expect-error TS2322: an existence the probe cannot confirm, with a start time, on purpose
          observeProcess: () => ({
            exists: null,
            startedAt: "2026-01-01T00:00:00Z",
          }),
        }),
        0,
      );
      const unobserved = (JSON.parse(output.pop()!) as StatusOutput).tasks[0]!;
      assert.equal(unobserved.group, "Needs attention");
      assert.equal(unobserved.ownership.confidence, "unknown");
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: true,
            startedAt: "2026-01-02T00:00:00Z",
          }),
        }),
        0,
      );
      const raw = output.pop()!;
      const reused = (JSON.parse(raw) as StatusOutput).tasks[0]!;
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
        ].join("\n"),
      );
      assert.equal(
        await main(["status", "--state-dir", directory, "--json"], {
          observeProcess: () => ({
            exists: true,
            startedAt: "2026-01-01T00:00:00Z",
          }),
        }),
        0,
      );
      assert.equal(
        (JSON.parse(output.pop()!) as StatusOutput).tasks[0]!.ownership
          .confidence,
        "contradictory",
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
      }),
    );
    await writeFile(join(directory, "active-task.lock"), "invalid lease");
    await writeFile(
      join(directory, "diagnostics", "task", "coordinator-lifecycle.jsonl"),
      `${JSON.stringify({ taskId: "task", runId: "run", event: "run-started", at: "2026-01-01T00:00:00Z" })}\ninvalid line\n`,
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stdout) as StatusOutput;
    assert.equal(output.tasks[0]!.activity.at, "2026-01-01T00:00:00Z");
    assert.equal(output.tasks[0]!.group, "Needs attention");
    assert.match(
      output.tasks[0]!.reasons.join("; "),
      /Inspection is incomplete/,
    );
    assert.equal(output.tasks[0]!.errors.length, 2);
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
      JSON.stringify({ taskId: "running", status: "running" }),
    );
    await writeFile(
      join(directory, "failed.json"),
      JSON.stringify({
        taskId: "failed",
        status: "failed",
        diagnosticsRunIds: ["run-1"],
        events: [{ type: "diagnostics-linked", runId: "run-1" }],
      }),
    );
    await writeFile(
      join(directory, "active-task.lock"),
      JSON.stringify({ taskId: "failed", pid: 2 }),
    );
    await writeFile(
      join(directory, "diagnostics", "failed", "coordinator-lifecycle.jsonl"),
      `${JSON.stringify({ taskId: "failed", runId: "run-1", event: "run-started", pid: 1, at: "2026-01-01T00:00:00Z" })}\n`,
    );
    const result = spawnSync(
      process.execPath,
      ["coordinator/cli.ts", "status", "--state-dir", directory],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0);
    assert.match(
      result.stdout,
      /running[\s\S]*Nonterminal ownership is uncertain or contradictory/,
    );
    assert.match(
      result.stdout,
      /failed[\s\S]*Lease and diagnostics identify different processes/,
    );
    assert.doesNotMatch(result.stdout, /Recent outcomes:/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
