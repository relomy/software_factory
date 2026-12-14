import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import test from "node:test";

// The part of a `spawnSync` result a probe reads.
export interface ProbeResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error & { code?: string; path?: string };
}

export type ProbeRun = (
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => ProbeResult;

export const testWithSeatbelt =
  process.platform === "darwin" && sandboxExecAvailable() ? test : test.skip;

export function sandboxExecAvailable(run: ProbeRun = spawnSync): boolean {
  return classifyCapability(
    run(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        '(version 1)(allow default)(deny file-write* (literal "/dev/null"))',
        "/usr/bin/true",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
    isSandboxDenied,
  );
}

export function psAvailable(run: ProbeRun = spawnSync): boolean {
  return classifyCapability(
    run("/bin/ps", ["-p", String(process.pid), "-o", "pid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
    isPsDenied,
  );
}

function classifyCapability(
  result: ProbeResult,
  unavailable: (result: ProbeResult) => boolean,
): boolean {
  if (result.status === 0 && !result.error) return true;
  if (unavailable(result)) return false;
  const error = result.error ?? new Error(result.stderr || result.stdout);
  throw new Error(`capability probe failed: ${error.message}`, {
    cause: error,
  });
}

function isSandboxDenied(result: ProbeResult): boolean {
  return (
    result.status !== 0 &&
    /sandbox_apply: Operation not permitted/u.test(result.stderr ?? "")
  );
}

function isPsDenied(result: ProbeResult): boolean {
  return (
    result.status !== 0 &&
    result.error?.path === "/bin/ps" &&
    result.error?.code === "EPERM" &&
    /EPERM/u.test(result.error.message)
  );
}

export function sandboxExecUnavailable(result: ProbeResult): boolean {
  return isSandboxDenied(result);
}

export function psUnavailable(result: ProbeResult): boolean {
  return isPsDenied(result);
}
