import { randomUUID } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendPrivate,
  ensurePrivateDirectory,
  writePrivate,
} from "../coordinator/private-files.ts";
import { errorMessageText } from "../coordinator/error-output.ts";

// The run a supervisor starts; the JSON config of the command-line entry point.
export interface SupervisedRun {
  command: string;
  args?: string[];
  cwd: string;
  logDirectory: string;
  runId?: string;
  env?: NodeJS.ProcessEnv;
  metadata?: Record<string, unknown>;
}

// The `.exit.json` record, plus the run's metadata fields.
export interface SupervisorRecord {
  [field: string]: unknown;
  runId: string;
  supervisorPid: number;
  childPid: number | null;
  startedAt: string;
  endedAt: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  forwardedSignal: NodeJS.Signals | null;
  spawnError: { name: string; message: string; code?: string } | null;
  stdoutPath: string;
  stderrPath: string;
  eventsPath: string;
}

export function runSupervised({
  command,
  args = [],
  cwd,
  logDirectory,
  runId = randomUUID(),
  env = {},
  metadata = {},
}: SupervisedRun) {
  if (!command || !cwd || !logDirectory)
    throw new Error("command, cwd and logDirectory are required");

  const directory = resolve(logDirectory);
  ensurePrivateDirectory(directory);
  const prefix = `coordinator-${runId}`;
  const stdoutPath = join(directory, `${prefix}.stdout`);
  const stderrPath = join(directory, `${prefix}.stderr`);
  const eventsPath = join(directory, `${prefix}.events.jsonl`);
  const recordPath = join(directory, `${prefix}.exit.json`);
  const stdoutFd = openSync(stdoutPath, "a", 0o600);
  const stderrFd = openSync(stderrPath, "a", 0o600);
  const startedAt = new Date().toISOString();
  const supervisorPid = process.pid;
  let childPid: number | null = null;
  let terminal = false;
  let forwardedSignal: NodeJS.Signals | null = null;

  const appendEvent = (
    event: string,
    details: Record<string, unknown> = {},
  ) => {
    appendPrivate(
      eventsPath,
      `${JSON.stringify({
        at: new Date().toISOString(),
        runId,
        supervisorPid,
        childPid,
        event,
        ...details,
      })}\n`,
    );
  };

  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childPid = child.pid ?? null;
  appendEvent("child-started", {
    command,
    args,
    cwd,
    childPid,
    startedAt,
    ...metadata,
  });
  child.stdout.on("data", (chunk: Buffer) => writeSync(stdoutFd, chunk));
  child.stderr.on("data", (chunk: Buffer) => writeSync(stderrFd, chunk));

  const forward = (signal: NodeJS.Signals) => {
    if (terminal || forwardedSignal) return;
    forwardedSignal = signal;
    appendEvent("supervisor-signal", { signal });
    child.kill(signal);
  };
  const onSigint = () => forward("SIGINT");
  const onSigterm = () => forward("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  return new Promise<SupervisorRecord>((resolveResult, rejectResult) => {
    let spawnError: NodeJS.ErrnoException | undefined;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    child.once("error", (error: NodeJS.ErrnoException) => {
      terminal = true;
      spawnError = error;
      appendEvent("child-spawn-error", {
        name: error.name,
        message: error.message,
        code: error.code,
      });
    });
    child.once("exit", (code, childSignal) => {
      terminal = true;
      exitCode = code;
      signal = childSignal;
    });
    child.once("close", () => {
      closeSync(stdoutFd);
      closeSync(stderrFd);
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      const endedAt = new Date().toISOString();
      const record = {
        runId,
        supervisorPid,
        childPid,
        startedAt,
        endedAt,
        exitCode,
        signal,
        forwardedSignal,
        spawnError: spawnError
          ? {
              name: spawnError.name,
              message: spawnError.message,
              ...(spawnError.code ? { code: spawnError.code } : {}),
            }
          : null,
        stdoutPath,
        stderrPath,
        eventsPath,
        ...metadata,
      };
      try {
        if (!spawnError)
          appendEvent("child-exit", { exitCode, signal, endedAt });
        writePrivate(recordPath, `${JSON.stringify(record, null, 2)}\n`);
        resolveResult(record);
      } catch (error) {
        rejectResult(error);
      }
    });
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error("Usage: coordinator-supervisor.ts <config.json>");
    process.exitCode = 2;
  } else {
    try {
      const { readFileSync } = await import("node:fs");
      const config = JSON.parse(
        readFileSync(configPath, "utf8"),
      ) as SupervisedRun;
      const result = await runSupervised(config);
      if (result.spawnError) process.exitCode = 1;
      else if (result.signal) {
        const signalNumber = constants.signals[result.signal];
        process.exitCode = signalNumber ? 128 + signalNumber : 1;
      } else process.exitCode = result.exitCode ?? 1;
    } catch (error) {
      console.error(errorMessageText(error));
      process.exitCode = 1;
    }
  }
}
