import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DISALLOWED_PROVIDER_ENV } from "../coordinator/provider-credentials.ts";
import { psAvailable } from "../coordinator/test-capabilities.ts";
import { childEnv } from "./test-support/child-env.ts";

import {
  directGitEnv,
  hostLimits,
  suiteTimeoutFromEnv,
} from "./run-unit-tests.mjs";

const runner = new URL("./run-unit-tests.mjs", import.meta.url);
const hang = fixture("unit-test-hang.ts");
const failure = fixture("unit-test-failure.ts");
const skipWithoutPs = psAvailable() ? false : "sandbox denies /bin/ps";

function fixture(name) {
  return relative(
    process.cwd(),
    fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
  );
}

const totals = "tests 1 · pass 1 · fail 0 · skipped 0 · todo 0\n";

function writePassingFiles(root, count, { slowFirst = false } = {}) {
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

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runRunner(files, { env = process.env, dropNodeOptions = false } = {}) {
  return spawnSync(process.execPath, [fileURLToPath(runner), ...files], {
    env: childEnv(env, { dropNodeOptions }),
    encoding: "utf8",
    timeout: 60_000,
  });
}

// A passing run prints the totals line, one slowest-files line, then the spawn total, and nothing else.
function assertTotalsThenSlowest(stdout, expectedTotals = totals) {
  assert.ok(stdout.startsWith(expectedTotals), stdout);
  assert.match(
    stdout.slice(expectedTotals.length),
    /^slowest files: \d+\.\ds [^\n]+\nspawns: \d+ from \d+ files\n$/,
    stdout,
  );
}

function runFixture(
  testTimeoutMs,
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

test("a passing run names the five slowest files, slowest first", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = writePassingFiles(root, 7, { slowFirst: true });
  // Put the slow file last so the order comes from duration, not argument order.
  files.push(files.shift());
  const result = runRunner(files);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [, line, spawns] = result.stdout.split("\n");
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
`,
  );
  const result = runRunner([probe]);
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

function isRunning(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  const state = result.stdout.trim();
  return state.length > 0 && !state.startsWith("Z");
}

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

// A stand-in for the Command Line Tools tree: usr/bin/git plus the two
// directories git locates relative to its own real binary.
function fakeGitTree(t) {
  const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const usr = join(realpathSync(root), "tools", "usr");
  mkdirSync(join(usr, "bin"), { recursive: true });
  mkdirSync(join(usr, "libexec", "git-core"), { recursive: true });
  mkdirSync(join(usr, "share", "git-core", "templates"), { recursive: true });
  writeFileSync(join(usr, "bin", "git"), "#!/bin/sh\n", { mode: 0o755 });
  return { root, usr };
}

test("on darwin the runner puts the real git first on PATH with its exec and template dirs", (t) => {
  const { root, usr } = fakeGitTree(t);
  const env = directGitEnv(root, {
    platform: "darwin",
    path: "/usr/bin:/bin",
    resolveGit: () => join(usr, "bin", "git"),
  });
  assert.ok(env.PATH);
  const [shimDir, ...rest] = env.PATH.split(delimiter);
  assert.ok(shimDir);
  assert.equal(rest.join(delimiter), "/usr/bin:/bin");
  assert.equal(realpathSync(join(shimDir, "git")), join(usr, "bin", "git"));
  assert.equal(env.GIT_EXEC_PATH, join(usr, "libexec", "git-core"));
  assert.equal(
    env.GIT_TEMPLATE_DIR,
    join(usr, "share", "git-core", "templates"),
  );
  // Git finds these two beside the directory it is started from.
  for (const dir of ["libexec", "share"]) {
    assert.equal(
      realpathSync(join(dirname(shimDir), dir, "git-core")),
      join(usr, dir, "git-core"),
    );
  }
});

// A Seatbelt sandbox takes PATH from the runner but not GIT_EXEC_PATH, so a git
// started there finds its own files from where it was started. Apple git that
// cannot falls back to /Applications/Xcode.app, which the sandbox cannot read.
test(
  "the git the runner puts on PATH finds its own files without the runner's variables",
  { skip: process.platform !== "darwin" && "needs the Command Line Tools git" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "unit-test-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const env = directGitEnv(root, { path: "/usr/bin:/bin" });
    // The system gitconfig is found the same way, from the prefix git derives
    // from where it was started. `--html-path` reports a path from that prefix
    // without needing any file to exist, so it holds on a host with no Xcode
    // too. Under /Applications is the failure this guards against.
    const html = spawnSync("git", ["--html-path"], {
      env: { PATH: env.PATH },
      encoding: "utf8",
    });
    assert.equal(html.status, 0, html.stderr);
    const prefix = join(root, "git-usr") + sep;
    assert.ok(
      html.stdout.trim().startsWith(prefix),
      `git derived its prefix as ${html.stdout.trim()}, not inside ${prefix}`,
    );
    assert.ok(!html.stdout.includes("/Applications/"), html.stdout);
    const result = spawnSync("git", ["--exec-path"], {
      env: { PATH: env.PATH },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(env.GIT_EXEC_PATH);
    assert.equal(
      realpathSync(result.stdout.trim()),
      realpathSync(env.GIT_EXEC_PATH),
    );
  },
);

test("off darwin the runner leaves the environment alone and does not resolve git", () => {
  const env = directGitEnv("/unused", {
    platform: "linux",
    path: "/usr/bin",
    resolveGit: () => assert.fail("resolved git off darwin"),
  });
  assert.deepEqual(env, {});
});

test("on darwin a git whose exec or template dir is missing fails the run, with nothing half-set", (t) => {
  const { root, usr } = fakeGitTree(t);
  rmSync(join(usr, "libexec"), { recursive: true });
  assert.throws(
    () =>
      directGitEnv(root, {
        platform: "darwin",
        path: "/usr/bin",
        resolveGit: () => join(usr, "bin", "git"),
      }),
    /GIT_EXEC_PATH.*does not exist/,
  );
});

test("on darwin a git that cannot be resolved fails the run", (t) => {
  const { root } = fakeGitTree(t);
  assert.throws(
    () =>
      directGitEnv(root, {
        platform: "darwin",
        path: "/usr/bin",
        resolveGit: () => {
          throw new Error(
            "xcrun did not resolve Git inside Command Line Tools",
          );
        },
      }),
    /xcrun did not resolve/,
  );
});
