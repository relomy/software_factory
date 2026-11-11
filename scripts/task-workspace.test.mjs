import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const runner = resolve("scripts/task-workspace.mjs");

// Integration fixtures exercise real processes and a task-owned filesystem.

for (const code of [0, 7]) {
  test(`task workspace is removed after exit ${code}`, () => {
    const root = mkdtempSync(join(tmpdir(), "task-test-"));
    try {
      const result = spawnSync(
        process.execPath,
        [runner, process.execPath, "-e", `process.exit(${code})`],
        { env: { ...process.env, RUNNER_TEMP: root } }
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
  const { writeFileSync } = await import("node:fs");
  writeFileSync(marker, "keep");
  const child = spawn(
    process.execPath,
    [
      runner,
      process.execPath,
      "-e",
      `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(c.pid); setInterval(()=>{},1000)`,
    ],
    {
      env: { ...process.env, RUNNER_TEMP: root },
      stdio: ["ignore", "pipe", "inherit"],
    }
  );
  try {
    const pid = Number(
      await new Promise((resolve) =>
        child.stdout.once("data", (data) => resolve(data.toString().trim()))
      )
    );
    const ended = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGTERM");
    assert.equal(await ended, 143);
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
      }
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
      }
    );
    assert.equal(result.status, 0, result.stderr.toString());
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
