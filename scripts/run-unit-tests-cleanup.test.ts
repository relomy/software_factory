import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

const rootsIn = (dir: string) =>
  readdirSync(dir).filter((name) => name.startsWith("factory-unit-tests-"));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`two ${signal}s to the runner leave no isolated root`, async (t) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "unit-test-fixture-")),
    );
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const parent = join(root, "parent");
    mkdirSync(parent);
    const pidFile = join(root, "pid");
    const sweeping = join(root, "sweeping");
    // The sweep after the runner closes blocks, so the second signal lands
    // while the first one's cleanup is still running.
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { writeFileSync } from "node:fs";
         import { runUnitTests } from ${JSON.stringify(runner.href)};
         process.exitCode = await runUnitTests([${JSON.stringify(hang)}], {
           countSpawns: false,
           listEnvironmentTable: () => {
             writeFileSync(${JSON.stringify(sweeping)}, "");
             Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
             return "";
           },
         });`,
      ],
      {
        env: childEnv({
          ...process.env,
          TMPDIR: parent,
          UNIT_TEST_FIXTURE_PID_FILE: pidFile,
        }),
        stdio: "ignore",
      },
    );
    t.after(() => child.kill("SIGKILL"));
    const closed = once(child, "close");
    const deadline = Date.now() + 30_000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll until the fixture has started.
      await setTimeout(50);
    }
    assert.ok(existsSync(pidFile), "fixture did not start");
    const pid = Number(readFileSync(pidFile, "utf8"));
    t.after(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    child.kill(signal);
    while (!existsSync(sweeping) && Date.now() < deadline) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll until the first signal's cleanup is sweeping.
      await setTimeout(20);
    }
    assert.ok(existsSync(sweeping), "runner did not reach its sweep");
    child.kill(signal);
    const closeArgs: unknown[] = await closed;
    assert.equal(closeArgs[0], 1);
    assert.deepEqual(rootsIn(parent), []);
  });
}

const HOUR_MS = 3_600_000;

function startupRun(parent: string, listEnvironmentTableSource?: string) {
  const dir = join(parent, "..", "files");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "ok.test.mjs");
  writeFileSync(
    file,
    'import { test } from "node:test"; test("ok", () => {});\n',
  );
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests([${JSON.stringify(file)}], {
         countSpawns: false,
         ${listEnvironmentTableSource ?? ""}
       });`,
    ],
    {
      env: childEnv({ ...process.env, TMPDIR: parent }),
      encoding: "utf8",
      timeout: 60_000,
    },
  );
}

function makeRoot(parent: string, name: string, ageMs: number) {
  const path = join(parent, `factory-unit-tests-${name}`);
  mkdirSync(path);
  writeFileSync(join(path, "file"), "x");
  const when = new Date(Date.now() - ageMs);
  utimesSync(path, when, when);
  return path;
}

test(
  "startup removes an old unmarked root and keeps a new one and one a live process names",
  { skip: skipWithoutPs },
  (t) => {
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), "unit-test-fixture-")),
    );
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const parent = join(base, "parent");
    mkdirSync(parent);
    const dead = makeRoot(parent, "dead", 3 * HOUR_MS);
    const fresh = makeRoot(parent, "fresh", 1000);
    const named = makeRoot(parent, "named", 3 * HOUR_MS);
    const holder = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        env: { ...process.env, FACTORY_UNIT_RUN_ROOT: named },
        stdio: "ignore",
      },
    );
    t.after(() => holder.kill("SIGKILL"));
    const result = startupRun(parent);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(dead), false);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(named), true);
  },
);

test("startup keeps every old root when the process listing fails", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unit-test-fixture-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const parent = join(base, "parent");
  mkdirSync(parent);
  const old = makeRoot(parent, "old", 3 * HOUR_MS);
  const result = startupRun(
    parent,
    'listEnvironmentTable: () => { throw new Error("ps denied"); },',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(old), true);
});

test("a root that cannot be removed does not change the exit code", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unit-test-fixture-")));
  const parent = join(base, "parent");
  mkdirSync(parent);
  const old = makeRoot(parent, "locked", 3 * HOUR_MS);
  const sub = join(old, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "file"), "x");
  chmodSync(sub, 0o500);
  t.after(() => {
    chmodSync(sub, 0o700);
    rmSync(base, { recursive: true, force: true });
  });
  const when = new Date(Date.now() - 3 * HOUR_MS);
  utimesSync(old, when, when);
  const result = startupRun(parent, 'listEnvironmentTable: () => "",');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /not removed/u);
  assert.equal(existsSync(old), true);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} during the startup sweep ends the runner before it creates a root or starts the suite`, async (t) => {
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), "unit-test-fixture-")),
    );
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const parent = join(base, "parent");
    mkdirSync(parent);
    const old = makeRoot(parent, "old", 3 * HOUR_MS);
    const sweeping = join(base, "sweeping");
    const started = join(base, "started");
    const file = join(base, "started.test.mjs");
    writeFileSync(
      file,
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(started)}, "");`,
    );
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { writeFileSync } from "node:fs";
         import { runUnitTests } from ${JSON.stringify(runner.href)};
         process.exitCode = await runUnitTests([${JSON.stringify(file)}], {
           countSpawns: false,
           listEnvironmentTable: () => {
             writeFileSync(${JSON.stringify(sweeping)}, "");
             Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
             return "";
           },
         });`,
      ],
      { env: childEnv({ ...process.env, TMPDIR: parent }), stdio: "ignore" },
    );
    t.after(() => child.kill("SIGKILL"));
    const closed = once(child, "close");
    const deadline = Date.now() + 30_000;
    while (!existsSync(sweeping) && Date.now() < deadline) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll until the runner is inside the startup sweep.
      await setTimeout(20);
    }
    assert.ok(existsSync(sweeping), "runner did not reach its startup sweep");
    child.kill(signal);
    const closeArgs: unknown[] = await closed;
    assert.deepEqual(closeArgs, [null, signal]);
    assert.equal(existsSync(started), false, "the suite was started");
    assert.deepEqual(rootsIn(parent), [old.slice(parent.length + 1)]);
  });
}

test("startup keeps an old root a live process names by the real path when TMPDIR is a symlink", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unit-test-fixture-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const parent = join(base, "parent");
  mkdirSync(parent);
  const link = join(base, "link");
  symlinkSync(parent, link);
  const named = makeRoot(parent, "named", 3 * HOUR_MS);
  const result = startupRun(
    link,
    `listEnvironmentTable: () => "1 1 node FACTORY_UNIT_RUN_ROOT=${named}\\n",`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(named), true);
});

test("a run that is SIGKILLed leaves its root, and the next start removes it once it is past the age limit", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "unit-test-fixture-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const parent = join(base, "parent");
  mkdirSync(parent);
  const pidFile = join(base, "pid");
  const primaryPidFile = join(base, "primary-pid");
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests([${JSON.stringify(hang)}], {
         countSpawns: false,
       });`,
    ],
    {
      env: childEnv({
        ...process.env,
        TMPDIR: parent,
        UNIT_TEST_FIXTURE_PID_FILE: pidFile,
        UNIT_TEST_FIXTURE_PRIMARY_PID_FILE: primaryPidFile,
      }),
      // The orphans inherit this pipe, so it closes only when every one of them is gone.
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  child.stdout.resume();
  const pids: number[] = [];
  const killOrphans = () => {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  };
  t.after(() => {
    child.kill("SIGKILL");
    killOrphans();
  });
  const deadline = Date.now() + 30_000;
  const readPid = (file: string) =>
    existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  while (
    (readPid(pidFile) === 0 || readPid(primaryPidFile) === 0) &&
    Date.now() < deadline
  ) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll until the fixture has started.
    await setTimeout(50);
  }
  pids.push(readPid(pidFile), readPid(primaryPidFile));
  assert.ok(
    pids.every((pid) => pid > 0),
    "fixture did not start",
  );
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  // The runner is gone and nothing removed its root. End its orphans, then
  // wait for the last of them to close the pipe so none still writes there.
  killOrphans();
  await once(child.stdout, "close");
  const [left] = rootsIn(parent);
  assert.ok(left !== undefined, "the SIGKILLed run left no root to remove");
  assert.equal(rootsIn(parent).length, 1);
  const old = new Date(Date.now() - 3 * HOUR_MS);
  utimesSync(join(parent, left), old, old);
  const result = startupRun(parent, 'listEnvironmentTable: () => "",');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(rootsIn(parent), []);
});
