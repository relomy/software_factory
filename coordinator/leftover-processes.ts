// The sweep at a run's end ([ADR 0008](../docs/adr/0008-native-cleanup.md)): from the host, stop each process that
// belongs to the coordinator's user, has PID 1 as its parent and works inside one of the run's own folders, with its
// descendants. Best effort: it records what it stopped and what it could not, and never throws.
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { errorMessageText } from "./error-output.ts";
import {
  hostProcesses,
  stopCarriers,
  stopTargets,
  type ProcessEntry,
  type ProcessTable,
} from "./tagged-processes.ts";

const run = promisify(execFile);
const LSOF_TIMEOUT_MS = 5000;
// `ps` and `lsof` each take up to 5 seconds, and the stop waits up to 2 seconds per signal.
export const SWEEP_TIMEOUT_MS = 20_000;

/** The working directory of each process of the user, by pid. */
export type WorkingDirectories = () => Promise<Map<number, string>>;

// lsof(8), "OUTPUT FOR OTHER PROGRAMS": with `-F`, each process is a `p<pid>` line followed by one line per file, here
// `fcwd` (the descriptor) and `n<name>` (the path), as `-a -d cwd` selects the working directory only.
export function parseWorkingDirectories(stdout: string) {
  const directories = new Map<number, string>();
  let pid: number | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined)
      directories.set(pid, line.slice(1));
  }
  return directories;
}

export const lsofWorkingDirectories =
  (uid: number): WorkingDirectories =>
  async () => {
    const { stdout } = await run(
      "lsof",
      ["-a", "-d", "cwd", "-u", String(uid), "-Fpn"],
      { timeout: LSOF_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    );
    return parseWorkingDirectories(stdout);
  };

// The real path of `path`; when it is gone (a discarded worktree), that of its nearest existing ancestor with the rest
// appended, as lsof reports a working directory by its resolved path.
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    const absolute = resolve(path);
    const parent = dirname(absolute);
    return parent === absolute
      ? absolute
      : join(real(parent), basename(absolute));
  }
};

// Whether `path` is `folder` or inside it, on a path boundary: the folder of issue 12 does not hold that of issue 123.
const inside = (folder: string, path: string) =>
  path === folder ||
  path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

const describe = (entries: ProcessEntry[], pid: number) =>
  `pid ${pid} (${entries.find((entry) => entry.pid === pid)?.command.slice(0, 200) ?? "gone before it was listed"})`;

async function sweep({
  folders,
  record,
  table,
  workingDirectories,
  waitMs,
}: {
  folders: string[];
  record: (note: string) => unknown;
  table: ProcessTable;
  workingDirectories: WorkingDirectories;
  waitMs?: number;
}) {
  const roots = folders.map(real);
  const [directories, entries] = await Promise.all([
    workingDirectories(),
    table.list(),
  ]);
  const leftovers = new Set(
    entries
      .filter(
        (entry) =>
          entry.ppid === 1 &&
          entry.pid !== process.pid &&
          !entry.state.startsWith("Z"),
      )
      .filter((entry) => {
        const directory = directories.get(entry.pid);
        return (
          directory !== undefined &&
          roots.some((root) => inside(root, real(directory)))
        );
      })
      .map((entry) => entry.pid),
  );
  if (leftovers.size === 0) return;
  const targets = stopTargets(entries, (entry) => leftovers.has(entry.pid));
  // Every targeted pid is a carrier, so a descendant that outlives its parent (now parented to PID 1) still gets SIGKILL
  // and is checked.
  const targeted = new Set(targets);
  const remaining = await stopCarriers((entry) => targeted.has(entry.pid), {
    table,
    waitMs,
  });
  const lines = targets.map(
    (pid) =>
      `${remaining.includes(pid) ? "could not stop" : "stopped"} ${describe(entries, pid)}`,
  );
  await record(`Leftover processes of the run:\n${lines.join("\n")}`);
}

/**
 * Best-effort sweep of what the run left running in its own folders (its runtime folder and the worktrees it created).
 * Resolves whatever happens: a failure, a timeout or a failing `record` leaves no mark on the run but the note.
 */
export async function sweepLeftovers({
  folders,
  record,
  table = hostProcesses,
  workingDirectories = lsofWorkingDirectories(process.getuid?.() ?? -1),
  waitMs,
  timeoutMs = SWEEP_TIMEOUT_MS,
}: {
  folders: string[];
  record: (note: string) => unknown;
  table?: ProcessTable;
  workingDirectories?: WorkingDirectories;
  waitMs?: number;
  timeoutMs?: number;
}): Promise<void> {
  const note = async (text: string) => {
    try {
      await record(text);
    } catch {
      // Diagnostics are best effort too.
    }
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      sweep({ folders, record: note, table, workingDirectories, waitMs }).then(
        () => undefined,
      ),
      new Promise<string>((resolveTimeout) => {
        timer = setTimeout(
          () =>
            resolveTimeout(
              `The leftover-process sweep did not finish within ${timeoutMs} ms; processes may remain`,
            ),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
    if (outcome) await note(outcome);
  } catch (error) {
    await note(`The leftover-process sweep failed: ${errorMessageText(error)}`);
  } finally {
    clearTimeout(timer);
  }
}
