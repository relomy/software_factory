// The task-workspace supervisor: it removes the workspace after any exit, on cancellation and at its deadline,
// terminates descendants, and does not pass its handoff to a nested supervisor.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { runner } from "./task-workspace-fixture.ts";

// Integration fixtures exercise real processes and a task-owned filesystem.

test("prepared task does not pass its handoff to a nested supervisor", () => {
  const root = mkdtempSync(join(tmpdir(), "nested-handoff-"));
  const workspace = join(root, "outer");
  mkdirSync(workspace);
  writeFileSync(join(workspace, ".handoff-release"), "");
  try {
    const nested = `const {spawnSync}=require('node:child_process'); const r=spawnSync(process.execPath, ${JSON.stringify([runner, process.execPath, "-e", "process.exit(0)"])}, {timeout: 1500, encoding:'utf8'}); if (r.error) console.error(r.error.message); process.exit(r.status === 0 ? 0 : 1);`;
    const result = spawnSync(
      process.execPath,
      [runner, "--workspace", workspace, process.execPath, "-e", nested],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          PREPARE_HANDOFF: "1",
          TASK_RECORD: join(root, "record"),
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
        },
        encoding: "utf8",
        timeout: 8000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(root), ["record"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const code of [0, 7]) {
  test(`task workspace is removed after exit ${code}`, () => {
    const root = mkdtempSync(join(tmpdir(), "task-test-"));
    try {
      const result = spawnSync(
        process.execPath,
        [runner, process.execPath, "-e", `process.exit(${code})`],
        { env: { ...process.env, RUNNER_TEMP: root }, timeout: 10000 },
      );
      assert.equal(result.status, code);
      assert.deepEqual(readdirSync(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("cancellation terminates descendants and removes only the task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-test-"));
  const marker = join(root, "unrelated");
  const { writeFileSync: writeMarker } = await import("node:fs");
  writeMarker(marker, "keep");
  const child = spawn(
    process.execPath,
    [
      runner,
      process.execPath,
      "-e",
      `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); process.stdout.write(c.pid + '\\nfixture ready\\n'); setInterval(()=>{},1000)`,
    ],
    {
      env: { ...process.env, RUNNER_TEMP: root },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    const pid = await new Promise<number | undefined>((fulfill, reject) => {
      let output = "";
      const finish = (error: Error | null, reportedPid?: number) => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("error", onError);
        child.off("close", onClose);
        if (error) reject(error);
        else fulfill(reportedPid);
      };
      const fail = (reason: string) =>
        finish(
          new Error(
            `Descendant PID handshake ${reason}; expected a positive integer followed by a newline; fixture stdout prefix: ${JSON.stringify(output.slice(0, 160))}`,
          ),
        );
      const onData = (data: Buffer) => {
        output += data.toString();
        const newline = output.indexOf("\n");
        if (newline === -1) {
          if (output.length > 160)
            fail("exceeded 160 characters without a line");
          return;
        }
        const line = output.slice(0, newline).trim();
        const reportedPid = Number(line);
        if (!/^[1-9]\d*$/.test(line) || !Number.isSafeInteger(reportedPid)) {
          fail("received an invalid PID line");
          return;
        }
        finish(null, reportedPid);
      };
      const onError = (error: NodeJS.ErrnoException) =>
        fail(`could not start (${error.code})`);
      const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
        fail(
          `closed before a complete PID line (code ${code}, signal ${signal})`,
        );
      const timer = setTimeout(() => fail("timed out after 5 seconds"), 5000);
      child.stdout.on("data", onData);
      child.once("error", onError);
      child.once("close", onClose);
    });
    const ended = new Promise((fulfill) => child.once("close", fulfill));
    child.kill("SIGTERM");
    assert.equal(await ended, 143);
    assert.ok(pid !== undefined);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(readFileSync(marker, "utf8"), "keep");
    assert.deepEqual(readdirSync(root), ["unrelated"]);
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("deadline terminates a running task and removes its workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "task-test-"));
  try {
    const script = `import { runWorkspace } from ${JSON.stringify(new URL(`file://${runner}`).href)}; process.exitCode = await runWorkspace(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {deadlineMs: 150});`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        env: { ...process.env, RUNNER_TEMP: root },
        timeout: 10000,
      },
    );
    assert.equal(result.status, 143, result.stderr.toString());
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup waits for a stubborn group member after its leader exits", () => {
  const root = mkdtempSync(join(tmpdir(), "task-test-"));
  try {
    const script = `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']}); c.stdout.once('data',()=>process.exit(0));`;
    const result = spawnSync(
      process.execPath,
      [runner, process.execPath, "-e", script],
      {
        env: { ...process.env, RUNNER_TEMP: root },
        timeout: 10000,
      },
    );
    assert.equal(result.status, 0, result.stderr.toString());
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
