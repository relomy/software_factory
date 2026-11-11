import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export function createProcessDiagnostics({
  diagnosticsDirectory,
  taskId,
  runId = randomUUID(),
  pid = process.pid,
  parentPid = process.ppid,
  now = () => new Date().toISOString(),
  append = (path, line) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    appendFileSync(path, line, { mode: 0o600 });
    chmodSync(path, 0o600);
  },
}) {
  const path = join(diagnosticsDirectory, "coordinator-lifecycle.jsonl");
  return {
    runId,
    path,
    record(event, details = {}) {
      const line = `${JSON.stringify({
        at: now(),
        taskId,
        runId,
        pid,
        parentPid,
        event,
        ...details,
      })}\n`;
      append(path, line);
    },
  };
}

export function installProcessReporters(record, processLike = process) {
  processLike.once("exit", (exitCode) => {
    record("process-exit", { exitCode });
  });
  processLike.on("uncaughtExceptionMonitor", (error, origin) => {
    record("uncaught-exception", {
      origin,
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
  });
}
