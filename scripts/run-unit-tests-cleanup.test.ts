import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { psAvailable } from "../coordinator/test-capabilities.ts";
import { parseProcessLine } from "./run-unit-tests.mjs";
import { childEnv } from "./test-support/child-env.ts";

const runner = new URL("./run-unit-tests.mjs", import.meta.url);
const hang = relative(
  process.cwd(),
  fileURLToPath(new URL("./fixtures/unit-test-hang.ts", import.meta.url)),
);
const skipWithoutPs = psAvailable() ? false : "sandbox denies /bin/ps";

function runFixture(env: NodeJS.ProcessEnv, files: string[], denyPs = false) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests(process.argv.slice(1), {
         testTimeoutMs: 10000,
         suiteTimeoutMs: 2500,
         ${denyPs ? 'listProcesses: () => { throw new Error("spawnSync /bin/ps EPERM"); }' : ""}
       });`,
      ...files,
    ],
    { env: childEnv(env), encoding: "utf8", timeout: 15000 },
  );
}

function isRunning(pid: number) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  const state = result.stdout.trim();
  return state.length > 0 && !state.startsWith("Z");
}

for (const mode of ["pass", "fail"]) {
  test(
    `a run whose test ${mode}es leaves no detached fixture child alive`,
    { skip: skipWithoutPs },
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const pidFile = join(root, "pid");
      const result = runFixture(
        {
          ...process.env,
          UNIT_TEST_FIXTURE_PID_FILE: pidFile,
          UNIT_TEST_FIXTURE_MODE: mode,
        },
        [hang],
      );
      const pid = Number(readFileSync(pidFile, "utf8"));
      t.after(() => {
        if (isRunning(pid)) process.kill(pid, "SIGKILL");
      });
      assert.ifError(result.error);
      assert.equal(result.status, mode === "pass" ? 0 : 1, result.stderr);
      if (isRunning(pid)) await setTimeout(250);
      assert.equal(isRunning(pid), false, "detached fixture child survived");
    },
  );
}

test(
  "a detached child spawned with a rebuilt childEnv is still killed when the run ends",
  { skip: skipWithoutPs },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pidFile = join(root, "pid");
    const result = runFixture(
      {
        ...process.env,
        UNIT_TEST_FIXTURE_PID_FILE: pidFile,
        UNIT_TEST_FIXTURE_MODE: "pass",
        UNIT_TEST_FIXTURE_REBUILT_ENV: "1",
      },
      [hang],
    );
    const pid = Number(readFileSync(pidFile, "utf8"));
    t.after(() => {
      if (isRunning(pid)) process.kill(pid, "SIGKILL");
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    if (isRunning(pid)) await setTimeout(250);
    assert.equal(isRunning(pid), false, "child with a rebuilt env survived");
  },
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(
    `${signal} to the runner kills the test process and its detached child`,
    { skip: skipWithoutPs },
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const pidFile = join(root, "pid");
      const primaryPidFile = join(root, "primary");
      const child = spawn(process.execPath, [fileURLToPath(runner), hang], {
        env: childEnv({
          ...process.env,
          UNIT_TEST_FIXTURE_PID_FILE: pidFile,
          UNIT_TEST_FIXTURE_PRIMARY_PID_FILE: primaryPidFile,
        }),
        stdio: "ignore",
      });
      const closed = once(child, "close");
      const read = (file: string) => {
        try {
          return Number(readFileSync(file, "utf8"));
        } catch {
          return 0;
        }
      };
      const deadline = Date.now() + 30_000;
      while (
        (!read(pidFile) || !read(primaryPidFile)) &&
        Date.now() < deadline
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Poll until the fixture has recorded its pids.
        await setTimeout(50);
      }
      const pids = [read(pidFile), read(primaryPidFile)];
      t.after(() => {
        for (const pid of pids)
          if (pid && isRunning(pid)) process.kill(pid, "SIGKILL");
        child.kill("SIGKILL");
      });
      assert.ok(pids.every(Boolean), "fixture did not record its pids");
      child.kill(signal);
      await closed;
      if (pids.some(isRunning)) await setTimeout(250);
      for (const pid of pids) {
        assert.equal(
          isRunning(pid),
          false,
          `process ${pid} survived ${signal}`,
        );
      }
    },
  );
}

test("parseProcessLine reads the pid, group and rest of a ps line", () => {
  assert.deepEqual(parseProcessLine("  123  45 node -e x FOO=bar"), {
    pid: 123,
    pgid: 45,
    rest: "node -e x FOO=bar",
  });
  assert.equal(parseProcessLine("not a process line"), null);
  assert.equal(parseProcessLine(""), null);
});

test(
  "the suite deadline kills a marked detached child when the process tree walk fails",
  { skip: skipWithoutPs },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pidFile = join(root, "pid");
    const result = runFixture(
      { ...process.env, UNIT_TEST_FIXTURE_PID_FILE: pidFile },
      [hang],
      true,
    );
    const pid = Number(readFileSync(pidFile, "utf8"));
    t.after(() => {
      if (isRunning(pid)) process.kill(pid, "SIGKILL");
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unit suite exceeded 2500 ms/u, result.stderr);
    if (isRunning(pid)) await setTimeout(250);
    assert.equal(isRunning(pid), false, "marked child survived the timeout");
  },
);
