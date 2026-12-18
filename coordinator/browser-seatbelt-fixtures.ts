// Fixtures of the real-Seatbelt browser tests: where the provisioned tooling and the Dashboard checkout are, and the
// host's view of the processes a review started. Not a test file.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  defaultBrowserToolsRoot,
  locateBrowserTools,
} from "./browser-tools.ts";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { machSeatbeltSkipReason } from "./seatbelt-mach-fixtures.ts";

// The unit runner gives tests a private HOME; the tooling is provisioned under the account's real one.
export const toolsRoot = () =>
  process.env.FACTORY_TEST_BROWSER_TOOLS_ROOT ??
  defaultBrowserToolsRoot(userInfo().homedir);

export const hostTools = () => locateBrowserTools(toolsRoot());

export function browserSkipReason(): string | false {
  const seatbelt = machSeatbeltSkipReason();
  if (seatbelt) return seatbelt;
  try {
    hostTools();
  } catch (error) {
    return (error as Error).message;
  }
  try {
    resolveCommandLineToolsGit();
  } catch {
    return "Command Line Tools Git unavailable";
  }
  return false;
}

// A local checkout of relomy/dk_dashboard, cloned for the test and never written.
export const dashboardCheckout = () =>
  process.env.FACTORY_TEST_DASHBOARD_CHECKOUT;

export function dashboardSkipReason(): string | false {
  const browser = browserSkipReason();
  if (browser) return browser;
  const checkout = dashboardCheckout();
  return checkout && existsSync(join(checkout, "package-lock.json"))
    ? false
    : "set FACTORY_TEST_DASHBOARD_CHECKOUT to a relomy/dk_dashboard checkout (its setup needs the network)";
}

// A directory to put first on PATH, holding a `codex` that runs `browser-seatbelt-agent-child.ts`. The agent is copied alone,
// so the stream fixtures it imports (and theirs) are copied beside it.
export async function scriptedCodex(
  directory: string,
  mach: { script: string; probes: string[] },
) {
  await copyFile(
    new URL("browser-seatbelt-agent-child.ts", import.meta.url),
    join(directory, "agent.mts"),
  );
  for (const name of ["provider-stream-fixtures.ts", "model-allowlist.ts"])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Two small copies, one after another.
    await copyFile(new URL(name, import.meta.url), join(directory, name));
  await writeFile(join(directory, "mach.json"), JSON.stringify(mach));
  await writeFile(
    join(directory, "codex"),
    `#!/bin/sh\nexec '${process.execPath}' '${join(directory, "agent.mts")}' "$@"\n`,
  );
  await chmod(join(directory, "codex"), 0o755);
  return (mode: "close" | "abandon" | "hang" | "mach-only") =>
    writeFile(join(directory, "mode"), mode);
}

export interface Observation {
  agentPid: number;
  serverPid: number;
  url: string;
  flow: string[];
  mach: Record<string, number>;
  temporaryDirectory: string;
}

// Waits for the agent to report, from the one screenshot session that has not reported before.
export async function observation(
  runtimeDirectory: string,
  seen: Set<string>,
  isSettled: () => boolean,
) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polling for the agent's report.
    for (const name of await readdir(runtimeDirectory).catch(() => [])) {
      if (!name.startsWith("browser-review-") || seen.has(name)) continue;
      const session = join(runtimeDirectory, name);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Polling for the agent's report.
      const report = await readFile(
        join(session, "observation.json"),
        "utf8",
      ).catch(() => undefined);
      if (!report) continue;
      seen.add(name);
      return { session, ...(JSON.parse(report) as Observation) };
    }
    if (isSettled()) return undefined;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polling for the agent's report.
    await pause(200);
  }
  throw new Error("The agent reported nothing");
}

interface ProcessEntry {
  pid: number;
  ppid: number;
  command: string;
}

export function processTable(): ProcessEntry[] {
  return execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              ppid: Number(match[2]),
              command: match[3]!,
            },
          ]
        : [];
    });
}

// Everything a review started: the agent, its server, whatever names `root`, and all their descendants.
export function reviewProcesses(root: string, pids: number[]) {
  const table = processTable();
  const tracked = new Map(
    table
      .filter(
        (entry) => pids.includes(entry.pid) || entry.command.includes(root),
      )
      .map((entry) => [entry.pid, entry]),
  );
  let size;
  do {
    size = tracked.size;
    for (const entry of table)
      if (tracked.has(entry.ppid)) tracked.set(entry.pid, entry);
  } while (tracked.size > size);
  return [...tracked.values()];
}

// The tracked processes, and any new one naming `root`, that are still there after up to ten seconds.
export async function survivors(root: string, tracked: ProcessEntry[]) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const left = processTable().filter(
      (entry) =>
        entry.command.includes(root) ||
        tracked.some(
          (known) => known.pid === entry.pid && known.command === entry.command,
        ),
    );
    if (left.length === 0 || Date.now() > deadline) return left;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Processes exit shortly after their sandbox closes.
    await pause(250);
  }
}
