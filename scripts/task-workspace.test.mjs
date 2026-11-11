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
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const runner = resolve("scripts/task-workspace.mjs");

test("Actions shell cancellation cleans the task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "actions-signal-"));
  const record = join(root, "record.json");
  const workflow = readFileSync(
    ".github/workflows/manual-product-ci.yml",
    "utf8"
  );
  const command = workflow.match(
    /^        run: (.*task-workspace\.mjs.*)$/m
  )[1];
  const shellFile = join(root, "step.sh");
  writeFileSync(shellFile, command);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of [
    ["git", '[ "$1" != clone ] || mkdir product'],
    ["npm", ":"],
    ["node", `[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"`],
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const child = spawn("/bin/bash", ["-e", shellFile], {
    env: {
      ...process.env,
      RUNNER_TEMP: root,
      TASK_RECORD: record,
      GITHUB_WORKSPACE: process.cwd(),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      CANCELLATION_HOLD: "true",
      PRODUCT_CHECKOUT_TOKEN: "fixture",
      GITHUB_SERVER_URL: "https://example.test",
      GITHUB_REPOSITORY: "owner/repo",
      PATH: `${bin}:${process.env.PATH}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.on("data", (data) => {
    diagnostics += data;
  });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (data) => {
        if (data.toString().includes("phase cancellation-hold")) resolve();
      });
      child.once("close", () =>
        reject(new Error("hold not reached: " + diagnostics))
      );
    });
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGINT");
    let timeout;
    try {
      await Promise.race([
        ended,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("shell did not exit")),
            8000
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const verified = spawnSync(
      process.execPath,
      [resolve("scripts/verify-workspace.mjs"), record, "123.1"],
      { encoding: "utf8" }
    );
    assert.equal(verified.status, 0, verified.stderr + diagnostics);
  } finally {
    try {
      process.kill(-JSON.parse(readFileSync(record)).group, "SIGKILL");
    } catch {}
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("opt-in product hold is signalled and independently verified after cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "hold-test-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of [
    ["git", '[ "$1" != clone ] || mkdir product'],
    ["npm", ":"],
    ["node", ":"],
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const record = join(root, "record.json");
  const child = spawn(
    process.execPath,
    [runner, "sh", resolve("scripts/manual-product-ci.sh"), "pin"],
    {
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        TASK_RECORD: record,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        CANCELLATION_HOLD: "true",
        PRODUCT_CHECKOUT_TOKEN: "fixture",
        GITHUB_SERVER_URL: "https://example.test",
        GITHUB_REPOSITORY: "owner/repo",
        PATH: `${bin}:${process.env.PATH}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let diagnostics = "";
  child.stderr.on("data", (data) => {
    diagnostics += data;
  });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (data) => {
        if (data.toString().includes("phase cancellation-hold")) resolve();
      });
      child.once("close", () => reject(new Error("hold not reached")));
    });
    const ended = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGTERM");
    assert.equal(await ended, 143, diagnostics);
    const verified = spawnSync(
      process.execPath,
      [resolve("scripts/verify-workspace.mjs"), record, "123.1"],
      { encoding: "utf8" }
    );
    assert.equal(verified.status, 0, verified.stderr);
    for (const identity of [undefined, "456.1"]) {
      const args = [resolve("scripts/verify-workspace.mjs"), record];
      if (identity) args.push(identity);
      const rejected = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /invalid record/);
    }
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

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
