// The suite deadline: what the runner reports and which processes it kills.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  failure,
  hang,
  runner,
  skipWithoutPs,
} from "./run-unit-tests-fixture.ts";
import { childEnv } from "./test-support/child-env.ts";

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runFixture(
  testTimeoutMs: number,
  env = process.env,
  denyPs = false,
  files = [hang, failure],
) {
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
      ...files,
    ],
    { env: childEnv(env), encoding: "utf8", timeout: 15000 },
  );
}

test(
  "reports the assertion and the named test timeout before killing a stalled file",
  { skip: skipWithoutPs },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    // Top-level await is not subject to --test-timeout, so this file takes about
    // a second on its own, clearly longer than the immediately failing file.
    const slowFile = join(root, "slow.test.mjs");
    writeFileSync(
      slowFile,
      `import { setTimeout } from "node:timers/promises";\nawait setTimeout(1000);\n`,
    );
    const slow = relative(process.cwd(), slowFile);
    const result = runFixture(1000, process.env, false, [slow, failure, hang]);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `${failure} — fixture fails immediately\n  fixture assertion\n`,
      ),
      result.stderr,
    );
    assert.ok(
      result.stderr.includes(
        `${hang} — fixture never resolves\n  test timed out after 1000ms\n`,
      ),
      result.stderr,
    );
    assert.match(
      result.stderr,
      new RegExp(
        `\\nFinished files, slowest first:\\n  \\d+\\.\\ds  ${escapeRegExp(slow)}\\n  \\d+\\.\\ds  ${escapeRegExp(failure)}\\nUnit suite exceeded 2500 ms. Still running: ${escapeRegExp(hang)} \\(\\d+\\.\\ds\\)\\n$`,
      ),
      result.stderr,
    );
    assert.ok(!result.stdout.includes("slowest files"), result.stdout);
  },
);

test("the suite deadline kills the primary process group when ps fails", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pidFile = join(root, "pid");
  const result = runFixture(
    30000,
    { ...process.env, UNIT_TEST_FIXTURE_PRIMARY_PID_FILE: pidFile },
    true,
  );
  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") {
      t.skip("permission denied when checking fixture process liveness");
      return;
    }
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH"))
      throw error;
    alive = false;
  }
  if (alive) {
    t.after(() => process.kill(pid, "SIGKILL"));
    assert.fail(`hung fixture process ${pid} survived the suite deadline`);
  }
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  // The tree-walk notice follows this line on stderr, so the match ends at the newline.
  assert.match(
    result.stderr,
    new RegExp(
      `Unit suite exceeded 2500 ms. Still running: ${escapeRegExp(hang)} \\(\\d+\\.\\ds\\)\\n`,
    ),
    result.stderr,
  );
  assert.deepEqual(
    result.stderr
      .split("\n")
      .filter((line) => line.includes("tree walk skipped")),
    ["Unit suite process tree walk skipped: spawnSync /bin/ps EPERM"],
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
        `Unit suite exceeded 2500 ms. Still running: ${escapeRegExp(hang)} \\(\\d+\\.\\ds\\)\\n$`,
      ).test(result.stderr),
      result.stderr,
    );
    if (isRunning(pid)) await setTimeout(250);
    assert.equal(
      isRunning(pid),
      false,
      "detached fixture child survived the deadline",
    );
  },
);

function isRunning(pid: number) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  const state = result.stdout.trim();
  return state.length > 0 && !state.startsWith("Z");
}
