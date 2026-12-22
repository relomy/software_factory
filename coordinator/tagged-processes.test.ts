// Stopping what a tag names, from the host, with real processes and no sandbox: the review's base server and its
// setup run as the sandbox's processes, and Seatbelt refuses a signal from another sandbox instance.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { psAvailable, testWithSkipReason } from "./test-capabilities.ts";
import { setTimeout as pause } from "node:timers/promises";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  processTable,
  stopTagged,
  tagForBase,
  type ProcessEntry,
  type ProcessTable,
} from "./tagged-processes.ts";

const testWithPs = testWithSkipReason(
  psAvailable() ? undefined : "sandbox denies /bin/ps",
);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A detached `sh` that carries the tag and runs a child, as the base server's command does.
function startServer(tag: string, script: string) {
  const leader = spawn("/bin/sh", ["-c", `: ${tag}; ${script}; exit $?`], {
    detached: true,
    stdio: "ignore",
  });
  leader.unref();
  return leader.pid!;
}

async function childOf(leader: number) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const out = execFileSync("ps", ["-axo", "pid=,ppid="], {
      encoding: "utf8",
    });
    const line = out
      .split("\n")
      .map((row) => row.trim().split(/\s+/u).map(Number))
      .find(([, parent]) => parent === leader);
    if (line) return line[0]!;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polls the host's process table.
    await pause(20);
  }
  throw new Error("the server's child did not start");
}

testWithPs(
  "the process group of the tagged server stops, child included",
  async () => {
    const tag = `factory-base-${randomUUID()}`;
    const leader = startServer(tag, "sleep 300 & wait");
    const child = await childOf(leader);

    await stopTagged(tag);

    assert.equal(alive(leader), false);
    assert.equal(alive(child), false);
  },
);

testWithPs(
  "a server that ignores SIGTERM is killed after the wait",
  async () => {
    const tag = `factory-base-${randomUUID()}`;
    const leader = startServer(tag, "trap '' TERM; while :; do sleep 1; done");
    await childOf(leader);

    await stopTagged(tag, { waitMs: 300 });

    assert.equal(alive(leader), false);
  },
);

testWithPs("a process that does not carry the tag is left alone", async () => {
  const tag = `factory-base-${randomUUID()}`;
  const other = startServer(`factory-base-${randomUUID()}`, "sleep 300");
  try {
    await stopTagged(tag);
    assert.equal(alive(other), true);
  } finally {
    process.kill(-other, "SIGKILL");
  }
});

test("a process that stays after SIGKILL is a failure that names it", async () => {
  const stubborn: ProcessEntry = {
    pid: 987_001,
    ppid: 1,
    pgid: 987_001,
    state: "S",
    command: "/bin/sh -c : factory-base-stuck; sleep 300",
  };
  const signals: string[] = [];
  const table: ProcessTable = {
    list: async () => [stubborn],
    signal: (target, signal) => {
      signals.push(`${signal} ${target.group ? "-" : ""}${target.pid}`);
    },
  };

  await assert.rejects(
    stopTagged("factory-base-stuck", { waitMs: 50, table }),
    /987001/u,
  );
  assert.deepEqual(signals, ["SIGTERM -987001", "SIGKILL -987001"]);
});

test("a tag is unique to one base and carries a fixed prefix", () => {
  assert.notEqual(tagForBase(), tagForBase());
  assert.match(tagForBase(), /^factory-base-[0-9a-f-]{36}$/u);
});

test("a process listing that hangs ends at its time limit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fake-ps-"));
  const path = process.env.PATH;
  writeFileSync(join(directory, "ps"), "#!/bin/sh\nsleep 30\n");
  chmodSync(join(directory, "ps"), 0o755);
  process.env.PATH = `${directory}:${path}`;
  try {
    const started = Date.now();
    await assert.rejects(processTable(100).list());
    assert.ok(Date.now() - started < 5000);
  } finally {
    process.env.PATH = path;
    rmSync(directory, { recursive: true, force: true });
  }
});
