// The sweep at a run's end: processes of the coordinator's user, parented to PID 1, working inside one of the run's
// folders. Real processes, since the point is what `ps` and `lsof` show of them.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import {
  parseWorkingDirectories,
  sweepLeftovers,
} from "./leftover-processes.ts";
import type { ProcessEntry, ProcessTable } from "./tagged-processes.ts";
import { testWithProcessTools } from "./test-capabilities.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Stops what a test started and the sweep may already have stopped.
const forceStop = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone, which is what the sweep is for.
  }
};

let counter = 0;
// A unique duration, so `sleep <n>` names one process in the table.
const marker = () => 400_000 + process.pid * 10 + counter++;

function pidsOf(command: string) {
  const out = execFileSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/u.exec(line))
    .filter((match) => match?.[2]?.includes(command))
    .map((match) => Number(match![1]));
}

async function waitFor(command: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [found] = pidsOf(command);
    if (found) return found;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polls the host's process table.
    await pause(20);
  }
  throw new Error(`${command} did not start`);
}

// A server working in `directory` whose starter has exited, so PID 1 is its parent; it has a child of its own.
async function orphanIn(directory: string) {
  const length = marker();
  const starter = spawn(
    "/bin/sh",
    [
      "-c",
      `cd "$1" && { /bin/sh -c 'sleep ${length} & wait' & }; exit 0`,
      "sh",
      directory,
    ],
    { stdio: "ignore" },
  );
  await new Promise((resolve) => starter.once("exit", resolve));
  const child = await waitFor(`sleep ${length}`);
  return { child, length };
}

// A process in `directory` whose parent (this test's shell) is alive.
async function childIn(directory: string) {
  const length = marker();
  const shell = spawn("/bin/sh", ["-c", `sleep ${length} & wait`], {
    cwd: directory,
    stdio: "ignore",
  });
  const sleeper = await waitFor(`sleep ${length}`);
  return { shell, sleeper };
}

function folders() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "leftovers-")));
  const make = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };
  return { root, make, done: () => rmSync(root, { recursive: true }) };
}

const sweep = async (directories: string[]) => {
  const notes: string[] = [];
  await sweepLeftovers({
    folders: directories,
    record: (note) => notes.push(note),
  });
  return notes;
};

testWithProcessTools(
  "an orphan working in the run's folder stops with its child, and the note lists them",
  async () => {
    const { make, done } = folders();
    let started: number | undefined;
    try {
      const run = make("run");
      const { child } = await orphanIn(run);
      started = child;
      const server = execFileSync("ps", ["-o", "ppid=", "-p", String(child)], {
        encoding: "utf8",
      }).trim();

      const notes = await sweep([run]);

      assert.equal(alive(child), false);
      assert.equal(alive(Number(server)), false);
      assert.match(
        notes.join("\n"),
        new RegExp(`stopped.*pid ${child}\\b`, "u"),
      );
      assert.match(notes.join("\n"), new RegExp(`pid ${server}\\b`, "u"));
    } finally {
      // A regression must not leave the orphan running: its shell ends once its child does.
      if (started) forceStop(started);
      done();
    }
  },
);

testWithProcessTools(
  "an orphan in a worktree of the run stops, one in another run's folder does not",
  async () => {
    const { make, done } = folders();
    const other = make("other-run");
    const worktree = make("worktree");
    const { child: kept } = await orphanIn(other);
    let started: number | undefined;
    try {
      const { child: stopped } = await orphanIn(worktree);
      started = stopped;

      await sweep([make("own-run"), worktree]);

      assert.equal(alive(stopped), false);
      assert.equal(alive(kept), true);
    } finally {
      forceStop(kept);
      if (started) forceStop(started);
      done();
    }
  },
);

testWithProcessTools(
  "an orphan in the shared checkout, outside the run's worktrees, stays",
  async () => {
    const { make, done } = folders();
    const checkout = make("checkout");
    const { child: kept } = await orphanIn(checkout);
    try {
      await sweep([
        make("run"),
        join(checkout, ".sandcastle", "worktrees", "a"),
      ]);

      assert.equal(alive(kept), true);
    } finally {
      process.kill(kept, "SIGKILL");
      done();
    }
  },
);

testWithProcessTools(
  "the folder for issue 12 does not match the one for issue 123",
  async () => {
    const { make, done } = folders();
    const longer = make("issue-123");
    const { child: kept } = await orphanIn(longer);
    try {
      await sweep([join(longer, "..", "issue-12")]);

      assert.equal(alive(kept), true);
    } finally {
      process.kill(kept, "SIGKILL");
      done();
    }
  },
);

testWithProcessTools(
  "a process in the run's folder whose parent is alive stays",
  async () => {
    const { make, done } = folders();
    const run = make("run");
    const { shell, sleeper } = await childIn(run);
    try {
      const notes = await sweep([run]);

      assert.equal(alive(sleeper), true);
      assert.equal(alive(shell.pid!), true);
      assert.deepEqual(notes, []);
    } finally {
      shell.kill("SIGKILL");
      process.kill(sleeper, "SIGKILL");
      done();
    }
  },
);

const emptyTable: ProcessTable = {
  list: () => Promise.resolve([]),
  signal: () => {},
};

const entry = (pid: number, ppid: number): ProcessEntry => ({
  pid,
  ppid,
  pgid: pid,
  state: "S",
  command: `fake ${pid}`,
});

test("a leftover that survives SIGKILL is recorded as one that could not be stopped", async () => {
  const signals: string[] = [];
  const table: ProcessTable = {
    list: () => Promise.resolve([entry(9001, 1)]),
    signal: ({ pid }, signal) => void signals.push(`${signal} ${pid}`),
  };
  const notes: string[] = [];

  await sweepLeftovers({
    folders: ["/run"],
    record: (note) => notes.push(note),
    table,
    workingDirectories: () => Promise.resolve(new Map([[9001, "/run/app"]])),
    waitMs: 120,
  });

  assert.deepEqual(signals.slice(0, 1), ["SIGTERM 9001"]);
  assert.match(notes.join("\n"), /could not stop.*pid 9001/u);
});

test("an orphan in a worktree deleted before the sweep, reached through a symlink, is still found", async () => {
  // A discard close removes the worktree first, so its path cannot be resolved; lsof reports the resolved path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "leftovers-link-")));
  try {
    mkdirSync(join(root, "real", "wt"), { recursive: true });
    symlinkSync("real", join(root, "link"));
    rmSync(join(root, "real", "wt"), { recursive: true });
    const signals: string[] = [];
    const table: ProcessTable = {
      list: () => Promise.resolve([entry(9002, 1)]),
      signal: ({ pid }, signal) => void signals.push(`${signal} ${pid}`),
    };

    await sweepLeftovers({
      folders: [join(root, "link", "wt")],
      record: () => {},
      table,
      workingDirectories: () =>
        Promise.resolve(new Map([[9002, join(root, "real", "wt")]])),
      waitMs: 120,
    });

    assert.deepEqual(signals.slice(0, 1), ["SIGTERM 9002"]);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("a failing lsof is recorded and the sweep still resolves", async () => {
  const notes: string[] = [];

  await sweepLeftovers({
    folders: ["/run"],
    record: (note) => notes.push(note),
    table: emptyTable,
    workingDirectories: () => Promise.reject(new Error("lsof: not allowed")),
  });

  assert.match(notes.join("\n"), /sweep failed.*lsof: not allowed/u);
});

test("a sweep that runs out of time is recorded and resolves", async () => {
  const notes: string[] = [];

  await sweepLeftovers({
    folders: ["/run"],
    record: (note) => notes.push(note),
    table: emptyTable,
    workingDirectories: () => new Promise(() => {}),
    timeoutMs: 50,
  });

  assert.match(notes.join("\n"), /sweep.*did not finish within 50 ms/u);
});

test("a diagnostics write that fails does not fail the sweep", async () => {
  await sweepLeftovers({
    folders: ["/run"],
    record: () => {
      throw new Error("disk full");
    },
    table: emptyTable,
    workingDirectories: () => Promise.reject(new Error("boom")),
  });
});

test("a child that ignores SIGTERM and outlives its parent still gets SIGKILL", async () => {
  // 10 leads its group (npm run dev) and dies on SIGTERM; its child 11 (vite) ignores it and is reparented to PID 1.
  let live: ProcessEntry[] = [
    { ...entry(10, 1), command: "npm run dev" },
    { ...entry(11, 10), pgid: 10, command: "vite" },
  ];
  const signals: string[] = [];
  const table: ProcessTable = {
    list: () => Promise.resolve(structuredClone(live)),
    signal: ({ pid, group }, signal) => {
      signals.push(`${signal} ${group ? "-" : ""}${pid}`);
      if (signal === "SIGTERM")
        live = [{ ...entry(11, 1), pgid: 10, command: "vite" }];
      else live = live.filter((each) => each.pid !== pid);
    },
  };
  const notes: string[] = [];

  await sweepLeftovers({
    folders: ["/run"],
    record: (note) => notes.push(note),
    table,
    workingDirectories: () => Promise.resolve(new Map([[10, "/run/app"]])),
    waitMs: 120,
  });

  assert.deepEqual(live, []);
  assert.ok(signals.includes("SIGKILL 11"), signals.join(", "));
  assert.match(notes.join("\n"), /stopped pid 11\b/u);
});

test("the lsof field output of a working directory is read by pid", () => {
  // Real output of `lsof -a -d cwd -u <uid> -Fpn` (lsof 4.91, macOS), cut to three processes.
  const output =
    "p873\nfcwd\nn/Users/factory/software-factory-runner\np883\nfcwd\nn/Users/factory/software-factory-runner\np960\nfcwd\nn/Users/factory/software-factory-runner\n";

  assert.deepEqual(
    [...parseWorkingDirectories(output)],
    [
      [873, "/Users/factory/software-factory-runner"],
      [883, "/Users/factory/software-factory-runner"],
      [960, "/Users/factory/software-factory-runner"],
    ],
  );
});
