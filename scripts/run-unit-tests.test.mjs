import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { psAvailable } from "../coordinator/test-capabilities.ts";

import { hostLimits } from "./run-unit-tests.mjs";

const runner = new URL("./run-unit-tests.mjs", import.meta.url);
const hang = fixture("unit-test-hang.ts");
const failure = fixture("unit-test-failure.ts");
const skipWithoutPs = psAvailable() ? false : "sandbox denies /bin/ps";

function fixture(name) {
  return relative(
    process.cwd(),
    fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
  );
}

const totals = "tests 1 · pass 1 · fail 0 · skipped 0 · todo 0\n";

function writePassingFiles(root, count, { slowFirst = false } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const file = join(root, `file-${index}.test.mjs`);
    const wait = slowFirst && index === 0 ? "await setTimeout(700);" : "";
    writeFileSync(
      file,
      `import { test } from "node:test";\nimport { setTimeout } from "node:timers/promises";\ntest("passes", async () => { ${wait} });\n`
    );
    return file;
  });
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runFixture(testTimeoutMs, env = process.env, denyPs = false) {
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runUnitTests } from ${JSON.stringify(runner.href)};
       process.exitCode = await runUnitTests(process.argv.slice(1), {
         testTimeoutMs: ${testTimeoutMs},
         suiteTimeoutMs: 2500,
         ${denyPs ? 'listProcesses: () => { throw new Error("spawnSync /bin/ps EPERM"); }' : ""}
       });`,
      hang,
      failure,
    ],
    { env: childEnv, encoding: "utf8", timeout: 15000 }
  );
}

test(
  "reports the assertion and the named test timeout before killing a stalled file",
  { skip: skipWithoutPs },
  () => {
    const result = runFixture(1000);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `${failure} — fixture fails immediately\n  fixture assertion\n`
      ),
      result.stderr
    );
    assert.ok(
      result.stderr.includes(
        `${hang} — fixture never resolves\n  test timed out after 1000ms\n`
      ),
      result.stderr
    );
    assert.match(
      result.stderr,
      new RegExp(
        `\\nFinished files, slowest first:\\n  \\d+\\.\\ds  ${escapeRegExp(failure)}\\nUnit suite exceeded 2500 ms. Still running: ${escapeRegExp(hang)} \\(\\d+\\.\\ds\\)\\n$`
      ),
      result.stderr
    );
  }
);

test("a passing run names the five slowest files, slowest first", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = writePassingFiles(root, 7, { slowFirst: true });
  // Put the slow file last so the order comes from duration, not argument order.
  files.push(files.shift());
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(runner), ...files],
    {
      env: childEnv,
      encoding: "utf8",
      timeout: 60000,
    }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [, line, ...rest] = result.stdout.split("\n");
  assert.deepEqual(rest, [""]);
  const entries = line.replace("slowest files: ", "").split(" · ");
  assert.equal(entries.length, 5, line);
  assert.match(entries[0], /^\d+\.\ds .*file-0\.test\.mjs$/);
  const seconds = entries.map((entry) => Number.parseFloat(entry));
  assert.deepEqual(
    seconds,
    [...seconds].sort((a, b) => b - a)
  );
});

test("a passing run prints the totals line and one slowest-files line, with no dot progress", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const passing = join(root, "passing.test.mjs");
  writeFileSync(
    passing,
    `import { test } from "node:test";\ntest("passes", () => {});\n`
  );
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [fileURLToPath(runner), passing], {
    env: childEnv,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith(totals), result.stdout);
  assert.match(
    result.stdout.slice(totals.length),
    /^slowest files: \d+\.\ds [^\n]+\n$/
  );
});

test("the runner guards fetch in test workers and their Node subprocesses", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = join(root, "fetch-guard.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("blocks external fetches and dispatches loopback fetches", async () => {
  const denied = { message: "Unit tests may not reach the network (example.com). Inject a fake fetch." };
  const reachedDispatcher = new Error("fetch reached the dispatcher");
  const options = { dispatcher: { dispatch() { throw reachedDispatcher; } } };
  const external = "https://example.com";

  for (const input of [external, new URL(external), new Request(external)]) {
    await assert.rejects(fetch(input, options), denied);
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    await assert.rejects(fetch("http://" + host + ":8080", options), { cause: reachedDispatcher });
  }

  const child = spawnSync(process.execPath, [
    "-e",
    'fetch("https://example.com", { dispatcher: { dispatch() { throw new Error("fetch reached the dispatcher"); } } })',
  ], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.ok(child.stderr.includes(denied.message), child.stderr);
});
`
  );
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  // The nested runner must supply its own preload even under an outer runner.
  delete childEnv.NODE_OPTIONS;
  const result = spawnSync(process.execPath, [fileURLToPath(runner), probe], {
    env: childEnv,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith(totals), result.stdout);
  assert.match(
    result.stdout.slice(totals.length),
    /^slowest files: \d+\.\ds [^\n]+\n$/
  );
});

test("a small host runs two files at a time under a longer suite ceiling", () => {
  assert.deepEqual(hostLimits(2), {
    suiteTimeoutMs: 450_000,
    testConcurrency: 2,
  });
  assert.deepEqual(hostLimits(1), {
    suiteTimeoutMs: 450_000,
    testConcurrency: 2,
  });
  // node's own default (one fewer than the CPU count) and the 300 s ceiling stay.
  assert.deepEqual(hostLimits(4), {
    suiteTimeoutMs: 300_000,
    testConcurrency: 3,
  });
  assert.deepEqual(hostLimits(12), {
    suiteTimeoutMs: 300_000,
    testConcurrency: 11,
  });
});

test("tests get a git identity that survives a changed HOME, and a root outside /tmp", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = join(root, "identity.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("commits with the supplied identity and keeps fixtures out of /tmp", () => {
  // Several coordinator tests point HOME at their own fixture.
  process.env.HOME = mkdtempSync(join(tmpdir(), "relocated-home-"));
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "feat: x");
  assert.equal(git("log", "-1", "--format=%an <%ae>"), "Factory Unit Tests <unit-tests@example.invalid>");
  for (const rejected of ["/tmp", "/var/tmp"]) {
    const base = realpathSync(rejected);
    for (const path of [realpathSync(tmpdir()), realpathSync(repo)])
      assert.ok(path !== base && !path.startsWith(base + "/"), path + " is under " + base);
  }
});
`
  );
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [fileURLToPath(runner), probe], {
    env: childEnv,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("the suite deadline kills the primary process group when ps fails", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pidFile = join(root, "pid");
  const result = runFixture(
    30000,
    { ...process.env, UNIT_TEST_FIXTURE_PRIMARY_PID_FILE: pidFile },
    true
  );
  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "EPERM") {
      t.skip("permission denied when checking fixture process liveness");
      return;
    }
    if (error.code !== "ESRCH") throw error;
    alive = false;
  }
  if (alive) {
    t.after(() => process.kill(pid, "SIGKILL"));
    assert.fail(`hung fixture process ${pid} survived the suite deadline`);
  }
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.ok(
    result.stderr.includes(
      "Unit suite exceeded 2500 ms. Still running: " + hang + " ("
    ),
    result.stderr
  );
  assert.deepEqual(
    result.stderr
      .split("\n")
      .filter((line) => line.includes("tree walk skipped")),
    ["Unit suite process tree walk skipped: spawnSync /bin/ps EPERM"]
  );
});

test(
  "the suite deadline kills descendants in detached process groups",
  { skip: skipWithoutPs },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pidFile = join(root, "pid");
    const result = runFixture(10000, {
      ...process.env,
      UNIT_TEST_FIXTURE_PID_FILE: pidFile,
    });
    const pid = Number(readFileSync(pidFile, "utf8"));
    t.after(() => {
      if (isRunning(pid)) process.kill(pid, "SIGKILL");
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.ok(
      new RegExp(
        `Unit suite exceeded 2500 ms. Still running: ${escapeRegExp(hang)} \\(\\d+\\.\\ds\\)\\n$`
      ).test(result.stderr),
      result.stderr
    );
    if (isRunning(pid)) await setTimeout(250);
    assert.equal(
      isRunning(pid),
      false,
      "detached fixture child survived the deadline"
    );
  }
);

function isRunning(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  const state = result.stdout.trim();
  return state.length > 0 && !state.startsWith("Z");
}
