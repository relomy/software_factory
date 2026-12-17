import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { appendPrivate, writePrivate } from "./private-files.ts";
import { errorMessageText } from "./error-output.ts";

export interface ProcessDiagnosticsOptions {
  diagnosticsDirectory: string;
  taskId: string;
  runId?: string;
  pid?: number;
  parentPid?: number;
  now?: () => string;
  onError?: (error: unknown) => void;
  append?: (path: string, line: string) => void;
  write?: (path: string, contents: string) => void;
}

export type ProcessEventDetails = Record<string, unknown>;

export interface ProcessDiagnostics {
  runId: string;
  path: string;
  record: (event: string, details?: ProcessEventDetails) => void;
  /** Writes the run's summary, `run-summary-<runId>.json`, beside the lifecycle file. Best effort like `record`: a
   * failing build or write goes to `onError` and never reaches the run. */
  recordSummary: (build: () => unknown | Promise<unknown>) => Promise<void>;
}

export interface ProcessLike {
  once: (event: "exit", listener: (exitCode: number) => void) => unknown;
  on: (
    event: "uncaughtExceptionMonitor",
    listener: (error: unknown, origin: string) => void,
  ) => unknown;
  removeListener: (
    event: "uncaughtExceptionMonitor",
    listener: (error: unknown, origin: string) => void,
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
      `Could not record process diagnostics: ${errorMessageText(error)}`,
    ),
  append = appendPrivate,
  write = writePrivate,
}: ProcessDiagnosticsOptions): ProcessDiagnostics {
  const path = join(diagnosticsDirectory, "coordinator-lifecycle.jsonl");
  const report = (error: unknown) => {
    try {
      onError(error);
    } catch {
      // Diagnostics must not interrupt the run, even if reporting their failure fails.
    }
  };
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
        report(error);
      }
    },
    async recordSummary(build) {
      try {
        write(
          join(diagnosticsDirectory, `run-summary-${runId}.json`),
          `${JSON.stringify(await build(), null, 2)}\n`,
        );
      } catch (error) {
        report(error);
      }
    },
  };
}

export function installProcessReporters(
  record: ProcessDiagnostics["record"],
  processLike: ProcessLike = process,
) {
  processLike.once("exit", (exitCode: number) => {
    record("process-exit", { exitCode });
  });
  const onUncaughtException = (error: unknown, origin: string) => {
    record("uncaught-exception", {
      origin,
      name: error instanceof Error ? error.name : "Error",
      message: errorMessageText(error),
    });
  };
  processLike.on("uncaughtExceptionMonitor", onUncaughtException);
  return () =>
    processLike.removeListener("uncaughtExceptionMonitor", onUncaughtException);
}
