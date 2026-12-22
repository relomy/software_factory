// Stops, from the host, the processes a caller names: `stopCarriers` takes any predicate, `stopTagged` those whose command
// line carries a tag. The review's base worktree runs its setup and its server inside the review sandbox, and Seatbelt
// refuses a signal sent from another sandbox instance, so a stop has to come from outside it. A tag is a random token
// placed in the command (`: <tag>;`), which no other process carries; the run-end sweep names processes by pid instead.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";

const run = promisify(execFile);
const POLL_MS = 50;
const WAIT_MS = 2000;
const PS_TIMEOUT_MS = 5000;

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  command: string;
}

// The host's process table and its signals; the second adapter exists so a test can show a process that stays.
export interface ProcessTable {
  list(): Promise<ProcessEntry[]>;
  signal(
    target: { pid: number; group: boolean },
    signal: "SIGTERM" | "SIGKILL",
  ): void;
}

export const processTable = (psTimeoutMs = PS_TIMEOUT_MS): ProcessTable => ({
  async list() {
    const { stdout } = await run(
      "ps",
      ["-axww", "-o", "pid=,ppid=,pgid=,stat=,command="],
      { timeout: psTimeoutMs },
    );
    return stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              ppid: Number(match[2]),
              pgid: Number(match[3]),
              state: match[4]!,
              command: match[5]!,
            },
          ]
        : [];
    });
  },
  signal({ pid, group }, signal) {
    try {
      process.kill(group ? -pid : pid, signal);
    } catch {
      // Gone already, or refused: either way the table shows whether it is still there, which `stopCarriers` returns (and `stopTagged` reports).
    }
  },
});

export const hostProcesses = processTable();

export const tagForBase = () => `factory-base-${randomUUID()}`;

// How a stop finds the processes it starts from; each carrier's descendants (or whole group) stop with it.
export type Carrier = (entry: ProcessEntry) => boolean;

// What the carriers name now: each carrier that leads its own process group stands for the whole group (a detached server
// and what it spawned), and each other carrier for itself and its descendants (a setup command's processes).
function targetsOf(table: ProcessEntry[], isCarrier: Carrier) {
  const live = table.filter(
    (entry) => !entry.state.startsWith("Z") && entry.pid !== process.pid,
  );
  const carriers = live.filter(isCarrier);
  const ownGroup = table.find((entry) => entry.pid === process.pid)?.pgid;
  const groups = new Set(
    carriers
      .filter((entry) => entry.pgid === entry.pid && entry.pid !== ownGroup)
      .map((entry) => entry.pid),
  );
  const members = new Set(
    live.filter((entry) => groups.has(entry.pgid)).map((entry) => entry.pid),
  );
  const tree = new Set(carriers.map((entry) => entry.pid));
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of live)
      if (tree.has(entry.ppid) && !tree.has(entry.pid)) {
        tree.add(entry.pid);
        grew = true;
      }
  }
  const singles = [...tree].filter(
    (pid) => !members.has(pid) && pid !== ownGroup,
  );
  return {
    groups: [...groups],
    singles,
    pids: [...members, ...singles],
  };
}

/** What a stop is about to signal: each carrier and its descendants, or the carrier's whole process group. */
export const stopTargets = (entries: ProcessEntry[], isCarrier: Carrier) =>
  targetsOf(entries, isCarrier).pids;

/**
 * Stops everything `isCarrier` names, with their descendants: SIGTERM, then SIGKILL after `waitMs`, then up to `waitMs`
 * more to see them gone. Resolves with the pids still running after SIGKILL, none when all stopped.
 */
export async function stopCarriers(
  isCarrier: Carrier,
  {
    waitMs = WAIT_MS,
    table = hostProcesses,
  }: { waitMs?: number; table?: ProcessTable } = {},
): Promise<number[]> {
  const sent = new Set<string>();
  const sendAll = (signal: "SIGTERM" | "SIGKILL", entries: ProcessEntry[]) => {
    const { groups, singles } = targetsOf(entries, isCarrier);
    for (const pid of groups)
      if (!sent.has(`${signal}-${pid}`)) {
        sent.add(`${signal}-${pid}`);
        table.signal({ pid, group: true }, signal);
      }
    for (const pid of singles)
      if (!sent.has(`${signal}${pid}`)) {
        sent.add(`${signal}${pid}`);
        table.signal({ pid, group: false }, signal);
      }
  };
  let remaining: number[] = [];
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- The second signal follows the first one's wait.
    let entries = await table.list();
    remaining = targetsOf(entries, isCarrier).pids;
    if (remaining.length === 0) return [];
    sendAll(signal, entries);
    const end = Date.now() + waitMs;
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Polls until the signalled processes are gone or the time is up.
      await pause(POLL_MS);
      // oxlint-disable-next-line eslint/no-await-in-loop -- As above.
      entries = await table.list();
      remaining = targetsOf(entries, isCarrier).pids;
      if (remaining.length === 0) return [];
      // A process the first pass did not see (the starter spawned the server meanwhile) gets the same signal.
      sendAll(signal, entries);
      if (Date.now() >= end) break;
    }
  }
  return remaining;
}

/**
 * Stops everything that carries `tag`. Resolves once nothing carrying the tag (or in its groups) is left; rejects
 * naming what stayed.
 */
export async function stopTagged(
  tag: string,
  options: { waitMs?: number; table?: ProcessTable } = {},
) {
  const remaining = await stopCarriers(
    (entry) => entry.command.includes(tag),
    options,
  );
  if (remaining.length > 0)
    throw new Error(
      `${remaining.length} process(es) of the review's base are still running after SIGKILL (pid ${remaining.join(", ")})`,
    );
}
