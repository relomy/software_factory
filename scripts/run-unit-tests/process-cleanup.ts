// Finds and kills the processes a unit run starts: the tree under the test
// runner at a deadline or signal, and the leftovers that name the run's root.
import { execFileSync } from "node:child_process";
import {
  errorMessageText,
  firstErrorLine,
} from "../../coordinator/error-output.ts";

export function listProcessTable() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: 1000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Every process the runner starts inherits this variable, whatever group it
// is in, so a leftover is found by it after its parent has gone.
export const RUN_MARKER_ENV = "FACTORY_UNIT_RUN_ROOT";

export function listProcessTableWithEnvironment() {
  const args =
    process.platform === "darwin"
      ? ["-axwwEo", "pid=,pgid=,command="]
      : ["axewwo", "pid=,pgid=,args="];
  return execFileSync("/bin/ps", args, {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// One ps line of the whole table: pid, process group, then the command (and,
// with the environment listing, its environment).
export function parseProcessLine(line: string) {
  const groups = /^\s*(?<pid>\d+)\s+(?<pgid>\d+)\s+(?<rest>.*)$/u.exec(
    line,
  )?.groups;
  if (groups === undefined) return null;
  const { pid, pgid, rest } = groups;
  if (rest === undefined) return null;
  return { pid: Number(pid), pgid: Number(pgid), rest };
}

export function sweepMarked(root: string, listEnvironmentTable: () => string) {
  let output;
  try {
    output = listEnvironmentTable();
  } catch (error) {
    // A Seatbelt sandbox refuses /bin/ps, which is setuid. That is expected
    // there, so the line must not read as a failed test run.
    console.error(
      error instanceof Error && "code" in error && error.code === "EPERM"
        ? "Leftover-process sweep unavailable in this sandbox; test results are unaffected."
        : `Unit suite leftover sweep skipped: ${firstErrorLine(error)}`,
    );
    return;
  }
  const marker = `${RUN_MARKER_ENV}=${root}`;
  for (const line of output.split("\n")) {
    const parsed = parseProcessLine(line);
    if (parsed === null || !parsed.rest.includes(marker)) continue;
    const { pid, pgid } = parsed;
    if (pid === process.pid) continue;
    try {
      // A group leader takes its group with it; any other process only itself.
      if (pgid === pid) killGroup(pid);
      else process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!isNoSuchProcess(error)) {
        console.error(
          `Unit suite leftover ${pid} not killed: ${errorMessageText(error)}`,
        );
      }
    }
  }
}

export function killTestTree(
  pid: number | undefined,
  listProcesses: () => string,
) {
  if (pid === undefined) return;
  try {
    // Include fixture subprocesses that created their own process group.
    let output;
    try {
      output = listProcesses();
    } catch (error) {
      console.error(
        `Unit suite process tree walk skipped: ${firstErrorLine(error)}`,
      );
      return;
    }
    const children = new Map<number, { child: number; group: number }[]>();
    for (const line of output.trim().split("\n")) {
      const [child, parent, group] = line.trim().split(/\s+/).map(Number);
      if (child === undefined || parent === undefined || group === undefined)
        continue;
      const siblings = children.get(parent) ?? [];
      siblings.push({ child, group });
      children.set(parent, siblings);
    }
    const groups = new Set<number>();
    const descendants = [pid];
    for (const parent of descendants) {
      for (const { child, group } of children.get(parent) ?? []) {
        descendants.push(child);
        if (group !== pid) groups.add(group);
      }
    }
    for (const group of groups) killGroup(group);
  } finally {
    killGroup(pid);
  }
}

// The process or group to signal has already gone.
function isNoSuchProcess(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

function killGroup(group: number) {
  try {
    process.kill(-group, "SIGKILL");
  } catch (error) {
    if (!isNoSuchProcess(error)) throw error;
  }
}
