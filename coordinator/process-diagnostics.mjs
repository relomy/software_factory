import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendPrivate } from "./private-files.mjs";

export function createProcessDiagnostics({
  diagnosticsDirectory,
  taskId,
  runId = randomUUID(),
  pid = process.pid,
  parentPid = process.ppid,
  now = () => new Date().toISOString(),
  onError = (error) =>
    console.error(
      `Could not record process diagnostics: ${error instanceof Error ? error.message : String(error)}`
    ),
  append = appendPrivate,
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
      try {
        append(path, line);
      } catch (error) {
        try {
          onError(error);
        } catch {
          // Diagnostics must not interrupt the run, even if reporting their failure fails.
        }
      }
    },
  };
}

export function installProcessReporters(record, processLike = process) {
  processLike.once("exit", (exitCode) => {
    record("process-exit", { exitCode });
  });
  const onUncaughtException = (error, origin) => {
    record("uncaught-exception", {
      origin,
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
  };
  processLike.on("uncaughtExceptionMonitor", onUncaughtException);
  return () =>
    processLike.removeListener("uncaughtExceptionMonitor", onUncaughtException);
}
