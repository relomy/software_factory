import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendPrivate } from "./private-files.ts";

export interface ProcessDiagnosticsOptions {
  diagnosticsDirectory: string;
  taskId: string;
  runId?: string;
  pid?: number;
  parentPid?: number;
  now?: () => string;
  onError?: (error: unknown) => void;
  append?: (path: string, line: string) => void;
}

export type ProcessEventDetails = Record<string, unknown>;

export interface ProcessDiagnostics {
  runId: string;
  path: string;
  record: (event: string, details?: ProcessEventDetails) => void;
}

export interface ProcessLike {
  once: (event: "exit", listener: (exitCode: number) => void) => unknown;
  on: (
    event: "uncaughtExceptionMonitor",
    listener: (error: unknown, origin: string) => void
  ) => unknown;
  removeListener: (
    event: "uncaughtExceptionMonitor",
    listener: (error: unknown, origin: string) => void
  ) => unknown;
}

export function createProcessDiagnostics({
  diagnosticsDirectory,
  taskId,
  runId = randomUUID(),
  pid = process.pid,
  parentPid = process.ppid,
  now = () => new Date().toISOString(),
  onError = (error: unknown) =>
    console.error(
      `Could not record process diagnostics: ${error instanceof Error ? error.message : String(error)}`
    ),
  append = appendPrivate,
}: ProcessDiagnosticsOptions): ProcessDiagnostics {
  const path = join(diagnosticsDirectory, "coordinator-lifecycle.jsonl");
  return {
    runId,
    path,
    record(event: string, details: ProcessEventDetails = {}) {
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

export function installProcessReporters(
  record: ProcessDiagnostics["record"],
  processLike: ProcessLike = process
) {
  processLike.once("exit", (exitCode: number) => {
    record("process-exit", { exitCode });
  });
  const onUncaughtException = (error: unknown, origin: string) => {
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
