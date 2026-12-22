import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import test, { type TestContext, type TestOptions } from "node:test";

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

export function seatbeltSkipReason(
  platform: string = process.platform,
  available: () => boolean = sandboxExecAvailable,
): string | undefined {
  if (platform !== "darwin") return "not macOS";
  if (!available()) return "sandbox-exec unavailable";
  return undefined;
}

type TestBody = (
  t: TestContext,
  done: (result?: unknown) => void,
) => void | Promise<void>;
export interface SeatbeltTest {
  (name: string, body: TestBody): Promise<void>;
  (name: string, options: TestOptions, body: TestBody): Promise<void>;
}

// A `test` that skips with the given reason (node:test's `skip: <string>`), so
// the skip list names why.
export function testWithSkipReason(reason: string | undefined): SeatbeltTest {
  if (reason === undefined) return test;
  return (
    name: string,
    optionsOrBody: TestOptions | TestBody,
    body?: TestBody,
  ) =>
    typeof optionsOrBody === "function"
      ? test(name, { skip: reason }, optionsOrBody)
      : test(name, { ...optionsOrBody, skip: reason }, body);
}

export const testWithSeatbelt: SeatbeltTest =
  testWithSkipReason(seatbeltSkipReason());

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

// The skip reason for tests that need the real `ps`; undefined where it runs.
export function psSkipReason(
  available: () => boolean = psAvailable,
): string | undefined {
  return available() ? undefined : "sandbox denies /bin/ps";
}

export const testWithPs: SeatbeltTest = testWithSkipReason(psSkipReason());

// The skip reason for tests that need the real `lsof`; undefined where it runs. A missing or sandbox-denied
// `/usr/sbin/lsof` skips (CI's Linux machines lack it); any other probe failure throws.
export function lsofSkipReason(run: ProbeRun = spawnSync): string | undefined {
  const result = run(
    "/usr/sbin/lsof",
    ["-a", "-d", "cwd", "-p", String(process.pid), "-Fpn"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (isLsofMissing(result)) return "/usr/sbin/lsof is missing";
  return classifyCapability(result, isLsofDenied)
    ? undefined
    : "sandbox denies /usr/sbin/lsof";
}

// The skip reason for tests that need the real `ps` and `lsof`; undefined where both run. A test file calls this
// itself (`testWithSkipReason(processToolsSkipReason())`), so importing this module alone runs no `lsof`.
export function processToolsSkipReason(
  psReason: () => string | undefined = psSkipReason,
  lsofReason: () => string | undefined = lsofSkipReason,
): string | undefined {
  return psReason() ?? lsofReason();
}

function isLsofMissing(result: ProbeResult): boolean {
  return (
    result.error?.path === "/usr/sbin/lsof" && result.error?.code === "ENOENT"
  );
}

function isLsofDenied(result: ProbeResult): boolean {
  return (
    result.status !== 0 &&
    result.error?.path === "/usr/sbin/lsof" &&
    result.error?.code === "EPERM"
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
