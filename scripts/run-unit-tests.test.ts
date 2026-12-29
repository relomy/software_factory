import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DISALLOWED_PROVIDER_ENV } from "../coordinator/provider-credentials.ts";
import { childEnv } from "./test-support/child-env.ts";

import {
  failure,
  hang,
  runner,
  skipWithoutPs,
} from "./run-unit-tests-fixture.ts";
import { hostLimits, suiteTimeoutFromEnv } from "./run-unit-tests.ts";

const totals = "tests 1 · pass 1 · fail 0 · skipped 0 · todo 0\n";

function writePassingFiles(
  root: string,
  count: number,
  { slowFirst = false } = {},
) {
  return Array.from({ length: count }, (_, index) => {
    const file = join(root, `file-${index}.test.mjs`);
    const wait = slowFirst && index === 0 ? "await setTimeout(3000);" : "";
    writeFileSync(
      file,
      `import { test } from "node:test";\nimport { setTimeout } from "node:timers/promises";\ntest("passes", async () => { ${wait} });\n`,
    );
    return file;
  });
}

function runRunner(
  files: string[],
  { env = process.env, dropNodeOptions = false, listFileTimes = false } = {},
) {
  return spawnSync(process.execPath, [fileURLToPath(runner), ...files], {
    env: {
      ...childEnv(env, { dropNodeOptions }),
      ...(listFileTimes && { FACTORY_LIST_FILE_TIMES: "1" }),
    },
    encoding: "utf8",
    timeout: 60_000,
  });
}

// A passing run prints the totals line, one slowest-files line, then the spawn total, and nothing else.
function assertTotalsThenSlowest(stdout: string, expectedTotals = totals) {
  assert.ok(stdout.startsWith(expectedTotals), stdout);
  assert.match(
    stdout.slice(expectedTotals.length),
    /^slowest files: \d+\.\ds [^\n]+\nspawns: \d+ from \d+ files\n$/,
    stdout,
  );
}

test("a passing run names the five slowest files, slowest first", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = writePassingFiles(root, 7, { slowFirst: true });
  // Put the slow file last so the order comes from duration, not argument order.
  const first = files.shift();
  assert.ok(first !== undefined);
  files.push(first);
  const result = runRunner(files);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [, line, spawns] = result.stdout.split("\n");
  assert.ok(line !== undefined && spawns !== undefined, result.stdout);
  assert.match(spawns, /^spawns: /, result.stdout);
  const entries = line.replace("slowest files: ", "").split(" · ");
  assert.equal(entries.length, 5, line);
  // Only the 3 s gap is guaranteed; other files may land anywhere on a loaded host.
  const slow = entries.find((entry) => entry.endsWith("file-0.test.mjs"));
  assert.ok(slow, line);
  assert.ok(Number.parseFloat(slow) >= 3, line);
  const durationsInSeconds = entries.map((entry) => Number.parseFloat(entry));
  assert.deepEqual(
    durationsInSeconds,
    [...durationsInSeconds].sort((a, b) => b - a),
    line,
  );
});

test("FACTORY_LIST_FILE_TIMES=1 lists every file's time with the CPU count and the files at once", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = writePassingFiles(root, 7);
  const result = runRunner(files, { listFileTimes: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [, line = ""] = result.stdout.split("\n");
  const header = `file times (${availableParallelism()} CPUs, ${hostLimits().testConcurrency} at once): `;
  assert.ok(line.startsWith(header), result.stdout);
  const entries = line.slice(header.length).split(" · ");
  assert.equal(entries.length, 7, line);
  for (const index of files.keys()) {
    assert.ok(
      entries.some((entry) => entry.endsWith(`file-${index}.test.mjs`)),
      line,
    );
  }
  assert.ok(!result.stdout.includes("slowest files"), result.stdout);
});

test("a failing run still names the slowest files after the totals", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const failing = join(root, "failing.test.mjs");
  writeFileSync(
    failing,
    `import { test } from "node:test";\ntest("fails", () => { throw new Error("fixture failure"); });\n`,
  );
  const result = runRunner([failing]);
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout);
  assertTotalsThenSlowest(
    result.stdout,
    "tests 1 · pass 0 · fail 1 · skipped 0 · todo 0\n",
  );
});

test("a passing run prints the totals line and one slowest-files line, with no dot progress", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const passing = join(root, "passing.test.mjs");
  writeFileSync(
    passing,
    `import { test } from "node:test";\ntest("passes", () => {});\n`,
  );
  const result = runRunner([passing]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assertTotalsThenSlowest(result.stdout);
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
`,
  );
  // The nested runner must supply its own preload even under an outer runner.
  const result = runRunner([probe], { dropNodeOptions: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assertTotalsThenSlowest(result.stdout);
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
  // Four CPUs, a hosted Linux runner: one file per CPU under the 300 s ceiling.
  assert.deepEqual(hostLimits(4), {
    suiteTimeoutMs: 300_000,
    testConcurrency: 4,
  });
  // Larger hosts keep node's own default, one fewer than the CPU count.
  assert.deepEqual(hostLimits(5), {
    suiteTimeoutMs: 300_000,
    testConcurrency: 4,
  });
  assert.deepEqual(hostLimits(12), {
    suiteTimeoutMs: 300_000,
    testConcurrency: 11,
  });
});

test("FACTORY_UNIT_SUITE_TIMEOUT_MS replaces the host suite timeout", () => {
  assert.equal(suiteTimeoutFromEnv({}), undefined);
  assert.equal(
    suiteTimeoutFromEnv({ FACTORY_UNIT_SUITE_TIMEOUT_MS: "" }),
    undefined,
  );
  assert.equal(
    suiteTimeoutFromEnv({ FACTORY_UNIT_SUITE_TIMEOUT_MS: "750000" }),
    750_000,
  );
  assert.equal(
    suiteTimeoutFromEnv({ FACTORY_UNIT_SUITE_TIMEOUT_MS: "2147483647" }),
    2_147_483_647,
  );
  // The host-derived defaults stay as they were.
  assert.equal(hostLimits(2).suiteTimeoutMs, 450_000);
  assert.equal(hostLimits(4).suiteTimeoutMs, 300_000);
});

test("an invalid FACTORY_UNIT_SUITE_TIMEOUT_MS is rejected, not ignored", () => {
  for (const value of [
    "abc",
    "0",
    "-5",
    "1.5",
    "1e3",
    "1e6",
    "007",
    "12 s",
    " ",
    "2147483648",
  ]) {
    assert.throws(
      () => suiteTimeoutFromEnv({ FACTORY_UNIT_SUITE_TIMEOUT_MS: value }),
      /FACTORY_UNIT_SUITE_TIMEOUT_MS must be a positive integer/u,
      value,
    );
  }
});

test("the runner exits 2 before any test when the suite timeout override is invalid", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(runner), failure], {
    env: { ...childEnv(), FACTORY_UNIT_SUITE_TIMEOUT_MS: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(
    result.stderr,
    /FACTORY_UNIT_SUITE_TIMEOUT_MS must be a positive integer/u,
  );
  assert.equal(result.stdout, "");
});

test(
  "the runner enforces FACTORY_UNIT_SUITE_TIMEOUT_MS as its suite ceiling",
  { skip: skipWithoutPs },
  () => {
    const result = spawnSync(process.execPath, [fileURLToPath(runner), hang], {
      env: { ...childEnv(), FACTORY_UNIT_SUITE_TIMEOUT_MS: "2500" },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unit suite exceeded 2500 ms\./u);
  },
);

test("a nested runner ignores an invalid FACTORY_UNIT_SUITE_TIMEOUT_MS in its parent's environment", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [file] = writePassingFiles(root, 1);
  assert.ok(file !== undefined);
  const result = runRunner([file], {
    env: { ...process.env, FACTORY_UNIT_SUITE_TIMEOUT_MS: "0" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /FACTORY_UNIT_SUITE_TIMEOUT_MS/u);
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
import { availableParallelism, tmpdir } from "node:os";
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
`,
  );
  const result = runRunner([probe]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("the test child gets no provider credentials or overrides from the parent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = join(root, "provider-env.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { test } from "node:test";

const names = ${JSON.stringify(DISALLOWED_PROVIDER_ENV)};
test("provider variables are absent", () => {
  assert.deepEqual(names.filter((name) => name in process.env), []);
});
`,
  );
  const env = { ...process.env };
  for (const name of DISALLOWED_PROVIDER_ENV) env[name] = "0";
  const result = runRunner([probe], { env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("tests get a Node compile cache inside the per-run isolated root", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = join(root, "compile-cache.test.mjs");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";

test("compile cache lives in the isolated root and reaches child nodes", () => {
  const isolatedRoot = dirname(process.env.TMPDIR);
  assert.equal(process.env.NODE_COMPILE_CACHE, join(isolatedRoot, "compile-cache"));
  const child = spawnSync(
    process.execPath,
    ["-p", "process.env.NODE_COMPILE_CACHE"],
    { encoding: "utf8" },
  );
  assert.equal(child.stdout.trim(), process.env.NODE_COMPILE_CACHE);
});
`,
  );
  const env = { ...process.env, NODE_COMPILE_CACHE: "/nonexistent/host-cache" };
  const result = runRunner([probe], { env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
});
