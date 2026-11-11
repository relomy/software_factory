import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  chmodSync,
  writeSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function runSupervised({
  command,
  args = [],
  cwd,
  logDirectory,
  runId = randomUUID(),
  env = {},
  metadata = {},
}) {
  if (!command || !cwd || !logDirectory)
    throw new Error("command, cwd and logDirectory are required");

  const directory = resolve(logDirectory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const prefix = `coordinator-${runId}`;
  const stdoutPath = join(directory, `${prefix}.stdout`);
  const stderrPath = join(directory, `${prefix}.stderr`);
  const eventsPath = join(directory, `${prefix}.events.jsonl`);
  const recordPath = join(directory, `${prefix}.exit.json`);
  const stdoutFd = openSync(stdoutPath, "a", 0o600);
  const stderrFd = openSync(stderrPath, "a", 0o600);
  const startedAt = new Date().toISOString();
  const supervisorPid = process.pid;
  let childPid = null;
  let terminal = false;
  let forwardedSignal = null;

  const appendEvent = (event, details = {}) => {
    appendFileSync(
      eventsPath,
      `${JSON.stringify({
        at: new Date().toISOString(),
        runId,
        supervisorPid,
        childPid,
        event,
        ...details,
      })}\n`,
      { mode: 0o600 }
    );
    chmodSync(eventsPath, 0o600);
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
  child.stdout.on("data", (chunk) => writeSync(stdoutFd, chunk));
  child.stderr.on("data", (chunk) => writeSync(stderrFd, chunk));

  const forward = (signal) => {
    if (terminal || forwardedSignal) return;
    forwardedSignal = signal;
    appendEvent("supervisor-signal", { signal });
    child.kill(signal);
  };
  const onSigint = () => forward("SIGINT");
  const onSigterm = () => forward("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  return new Promise((resolveResult, rejectResult) => {
    let spawnError;
    child.once("error", (error) => {
      spawnError = error;
      appendEvent("child-spawn-error", {
        name: error.name,
        message: error.message,
      });
    });
    child.once("exit", (exitCode, signal) => {
      terminal = true;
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
          ? { name: spawnError.name, message: spawnError.message }
          : null,
        stdoutPath,
        stderrPath,
        eventsPath,
        ...metadata,
      };
      try {
        appendEvent("child-exit", { exitCode, signal, endedAt });
        const fd = openSync(recordPath, "w", 0o600);
        try {
          writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
        } finally {
          closeSync(fd);
        }
        chmodSync(recordPath, 0o600);
        resolveResult(record);
      } catch (error) {
        rejectResult(error);
      }
    });
    child.once("close", () => {
      closeSync(stdoutFd);
      closeSync(stderrFd);
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
    });
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error("Usage: coordinator-supervisor.mjs <config.json>");
    process.exitCode = 2;
  } else {
    try {
      const { readFileSync } = await import("node:fs");
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      await runSupervised(config);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
