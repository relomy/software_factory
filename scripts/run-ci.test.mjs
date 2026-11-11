import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

for (const [signal, code, stubborn] of [
  ["SIGINT", 130, false],
  ["SIGTERM", 143, true],
])
  test(
    `CI ${signal} terminates children and removes only task temporary state (stubborn=${stubborn})`,
    { timeout: 15000 },
    async () => {
      const root = mkdtempSync(join(tmpdir(), "ci-fixture-"));
      const fixture = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.on('SIGTERM', () => { ${stubborn ? "" : "child.on('exit', () => process.exit(0));"} });
    console.log(JSON.stringify({ pid: child.pid, temp: process.env.TMPDIR }));
    setInterval(() => {}, 1000);
  `;
      let runner;
      let pid;
      try {
        runner = spawn(
          process.execPath,
          ["scripts/run-ci.mjs", process.execPath, "-e", fixture],
          {
            env: { ...process.env, RUNNER_TEMP: root },
            stdio: ["ignore", "pipe", "pipe"],
          }
        );
        let stderr = "";
        runner.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        const completed = once(runner, "exit");
        const output = await Promise.race([
          once(runner.stdout, "data").then(([chunk]) =>
            JSON.parse(chunk.toString())
          ),
          completed.then(() => {
            throw new Error(`fixture exited before ready: ${stderr}`);
          }),
        ]);
        pid = output.pid;
        assert.ok(existsSync(output.temp));
        runner.kill(signal);
        const [exitCode] = await completed;
        assert.equal(exitCode, code, stderr);
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        assert.equal(existsSync(output.temp), false);
        assert.ok(existsSync(root));
      } finally {
        runner?.kill("SIGKILL");
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

test("reuse removes interrupted CI state, preserves neighboring data and propagates failure", () => {
  const root = mkdtempSync(join(tmpdir(), "ci-reuse-"));
  try {
    const stale = join(root, "software-factory-ci", "task-stale");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "interrupted"), "disposable");
    const neighbor = join(root, "unrelated");
    writeFileSync(neighbor, "preserve");
    const result = spawnSync(
      process.execPath,
      [
        "scripts/run-ci.mjs",
        process.execPath,
        "-e",
        "console.log(process.env.TMPDIR); process.exit(7)",
      ],
      { env: { ...process.env, RUNNER_TEMP: root }, encoding: "utf8" }
    );
    assert.equal(result.status, 7, result.stderr);
    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(result.stdout.trim()), false);
    assert.equal(readFileSync(neighbor, "utf8"), "preserve");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
