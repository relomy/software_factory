import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isRecord,
  readJsonLines,
} from "../scripts/test-support/json-reader.ts";
import { main } from "./cli.ts";
import {
  createProcessDiagnostics,
  installProcessReporters,
  type ProcessEventDetails,
} from "./process-diagnostics.ts";

test("process diagnostics correlate phase lifecycle events and retain signal and exit details", () => {
  const lines: unknown[] = [];
  const diagnostics = createProcessDiagnostics({
    diagnosticsDirectory: "/state/diagnostics/task-16",
    taskId: "task-16",
    runId: "run-abc",
    pid: 123,
    parentPid: 45,
    now: () => "2026-11-11T00:23:06.000Z",
    append: (_path: string, line: string) => lines.push(JSON.parse(line)),
  });

  diagnostics.record("run-started", { phase: "implementation" });
  diagnostics.record("signal-received", { signal: "SIGTERM" });
  diagnostics.record("run-ended", { exitCode: 1, status: "failed" });

  assert.deepEqual(lines, [
    {
      at: "2026-11-11T00:23:06.000Z",
      taskId: "task-16",
      runId: "run-abc",
      pid: 123,
      parentPid: 45,
      event: "run-started",
      phase: "implementation",
    },
    {
      at: "2026-11-11T00:23:06.000Z",
      taskId: "task-16",
      runId: "run-abc",
      pid: 123,
      parentPid: 45,
      event: "signal-received",
      signal: "SIGTERM",
    },
    {
      at: "2026-11-11T00:23:06.000Z",
      taskId: "task-16",
      runId: "run-abc",
      pid: 123,
      parentPid: 45,
      event: "run-ended",
      exitCode: 1,
      status: "failed",
    },
  ]);
});

test("process exit reporter records the actual exit code", () => {
  const events: unknown[] = [];
  const processLike = new EventEmitter();
  installProcessReporters(
    (event: string, details?: ProcessEventDetails) =>
      events.push({ event, details }),
    processLike,
  );

  processLike.emit("exit", 7);

  assert.deepEqual(events, [
    { event: "process-exit", details: { exitCode: 7 } },
  ]);
});

test("uncaught exception monitor records the failure reason without intercepting it", () => {
  const events: unknown[] = [];
  const processLike = new EventEmitter();
  installProcessReporters(
    (event: string, details?: ProcessEventDetails) =>
      events.push({ event, details }),
    processLike,
  );

  processLike.emit(
    "uncaughtExceptionMonitor",
    new Error("coordinator failed"),
    "uncaughtException",
  );

  assert.deepEqual(events, [
    {
      event: "uncaught-exception",
      details: {
        origin: "uncaughtException",
        name: "Error",
        message: "coordinator failed",
      },
    },
  ]);
});

test("a diagnostic write failure is reported without throwing into the run", () => {
  const errors: string[] = [];
  const diagnostics = createProcessDiagnostics({
    diagnosticsDirectory: "/state/diagnostics/task-16",
    taskId: "task-16",
    runId: "run-abc",
    append: () => {
      throw new Error("disk full");
    },
    onError: (error: unknown) => errors.push((error as Error).message),
  });

  assert.doesNotThrow(() => diagnostics.record("run-started"));
  assert.deepEqual(errors, ["disk full"]);
});

test("process reporters can end one run's exception reporting without changing another run", () => {
  const events: unknown[] = [];
  const processLike = new EventEmitter();
  const stopFirst = installProcessReporters(
    (event: string) => events.push(["first", event]),
    processLike,
  );
  installProcessReporters(
    (event: string) => events.push(["second", event]),
    processLike,
  );

  stopFirst();
  processLike.emit("uncaughtExceptionMonitor", new Error("failure"), "throw");
  processLike.emit("exit", 7);

  assert.deepEqual(events, [
    ["second", "uncaught-exception"],
    ["first", "process-exit"],
    ["second", "process-exit"],
  ]);
});

test("the CLI records a handled SIGTERM against the run and its terminal error", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-signal-diagnostics-"));
  try {
    const taskPath = join(root, "task.json");
    const stateDirectory = join(root, "state");
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "signal-fixture",
        title: "Signal fixture",
        request: "Wait for an abort.",
        input: { head: "b".repeat(40) },
      }),
    );

    let markRunnerStarted: () => void;
    const runnerStarted = new Promise<void>((resolve) => {
      markRunnerStarted = resolve;
    });
    const running = main(
      ["run", "--task", taskPath, "--state-dir", stateDirectory],
      {
        createPhaseRunner: async () => ({
          async run(_phase: string, { signal }: { signal: AbortSignal }) {
            markRunnerStarted();
            return await new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            });
          },
        }),
      },
    );
    await runnerStarted;
    process.emit("SIGTERM");
    assert.equal(await running, 1);

    const lines = readJsonLines(
      await readFile(
        join(
          stateDirectory,
          "diagnostics",
          "signal-fixture",
          "coordinator-lifecycle.jsonl",
        ),
        "utf8",
      ),
    );
    const events = lines.filter(isRecord);
    assert.equal(
      events.length,
      lines.length,
      "every lifecycle line is an object",
    );
    assert.deepEqual(
      events.map(({ event }) => event),
      ["run-started", "signal-received", "run-error", "run-ended"],
    );
    assert.equal(events[1]!.signal, "SIGTERM");
    assert.equal(events.at(-1)!.exitCode, 1);
    assert.equal(new Set(events.map(({ runId }) => runId)).size, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
