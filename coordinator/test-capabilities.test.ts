import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  seatbeltSkipReason,
  psAvailable,
  psSkipReason,
  psUnavailable,
  lsofSkipReason,
  processToolsSkipReason,
  sandboxExecAvailable,
  sandboxExecUnavailable,
} from "./test-capabilities.ts";

const deniedSandbox = {
  status: 1,
  stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n",
};
const deniedPs = {
  status: null,
  error: Object.assign(new Error("spawnSync /bin/ps EPERM"), {
    code: "EPERM",
    path: "/bin/ps",
  }),
};

test("capability classification recognizes only the specific sandbox denials", () => {
  assert.equal(sandboxExecUnavailable(deniedSandbox), true);
  assert.equal(psUnavailable(deniedPs), true);
  for (const failure of [
    { status: 1, stderr: "sandbox-exec: invalid profile" },
    { status: 127, stderr: "not found" },
    { status: 1, stderr: "Operation not permitted" },
    {
      status: null,
      error: Object.assign(new Error("spawnSync /bin/ps EPERM"), {
        code: "EPERM",
      }),
    },
    {
      status: 1,
      error: Object.assign(new Error("Operation not permitted"), {
        code: "EACCES",
      }),
    },
  ]) {
    assert.equal(sandboxExecUnavailable(failure), false);
    assert.equal(psUnavailable(failure), false);
  }
});

test("capability probes preserve success and surface unrelated failures", () => {
  const success = (command: string) => ({
    status: 0,
    stdout: command,
    stderr: "",
  });
  assert.equal(
    sandboxExecAvailable((command) => success(command)),
    true,
  );
  assert.equal(
    psAvailable((command) => success(command)),
    true,
  );
  assert.equal(
    sandboxExecAvailable(() => deniedSandbox),
    false,
  );
  assert.equal(
    psAvailable(() => deniedPs),
    false,
  );
  assert.throws(
    () => sandboxExecAvailable(() => ({ status: 1, stderr: "bad profile" })),
    /capability probe failed/u,
  );
  assert.throws(
    () => psAvailable(() => ({ status: 1, stderr: "bad args" })),
    /capability probe failed/u,
  );
});

test("seatbeltSkipReason names why the Seatbelt tests skip", () => {
  assert.equal(
    seatbeltSkipReason("linux", () => true),
    "not macOS",
  );
  assert.equal(
    seatbeltSkipReason("darwin", () => false),
    "sandbox-exec unavailable",
  );
  assert.equal(
    seatbeltSkipReason("darwin", () => true),
    undefined,
  );
});

test("a skipped Seatbelt test reports its reason in the skip list", () => {
  const dir = mkdtempSync(join(tmpdir(), "skip-reason-"));
  try {
    const fixture = join(dir, "fixture.test.ts");
    writeFileSync(
      fixture,
      `import { testWithSkipReason } from ${JSON.stringify(
        new URL("./test-capabilities.ts", import.meta.url).href,
      )};
testWithSkipReason("not macOS")("needs seatbelt", () => {});
`,
    );
    // A nested run under `node --test` would be a subtest, not a fresh run.
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        `--test-reporter=${fileURLToPath(new URL("../scripts/test-summary-reporter.ts", import.meta.url))}`,
        fixture,
      ],
      {
        encoding: "utf8",
        env: { ...env, FACTORY_LIST_SKIPS: "1" },
      },
    );
    assert.match(result.stdout, /needs seatbelt: not macOS\n/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("psSkipReason names ps only when ps is unavailable", () => {
  assert.equal(
    psSkipReason(() => true),
    undefined,
  );
  assert.equal(
    psSkipReason(() => false),
    "sandbox denies /bin/ps",
  );
});

test("lsofSkipReason skips for a denied or missing lsof and throws on other failures", () => {
  const error = (code: string) =>
    Object.assign(new Error(`spawnSync /usr/sbin/lsof ${code}`), {
      code,
      path: "/usr/sbin/lsof",
    });
  assert.equal(
    lsofSkipReason(() => ({ status: 0, stdout: "p1\n" })),
    undefined,
  );
  assert.equal(
    lsofSkipReason(() => ({ status: null, error: error("EPERM") })),
    "sandbox denies /usr/sbin/lsof",
  );
  assert.equal(
    lsofSkipReason(() => ({ status: null, error: error("ENOENT") })),
    "/usr/sbin/lsof is missing",
  );
  assert.throws(
    () => lsofSkipReason(() => ({ status: null, error: error("EACCES") })),
    /capability probe failed/u,
  );
  assert.throws(
    () => lsofSkipReason(() => ({ status: 1, stderr: "bad args" })),
    /capability probe failed/u,
  );
});

test("processToolsSkipReason names the first missing tool and probes lsof only when ps runs", () => {
  assert.equal(
    processToolsSkipReason(
      () => "sandbox denies /bin/ps",
      () => assert.fail("lsof probed"),
    ),
    "sandbox denies /bin/ps",
  );
  assert.equal(
    processToolsSkipReason(
      () => undefined,
      () => "/usr/sbin/lsof is missing",
    ),
    "/usr/sbin/lsof is missing",
  );
  assert.equal(
    processToolsSkipReason(
      () => undefined,
      () => undefined,
    ),
    undefined,
  );
});

test("importing test-capabilities runs no lsof", () => {
  const dir = mkdtempSync(join(tmpdir(), "no-lsof-"));
  try {
    // A `lsof` first on PATH that records its use would only catch PATH lookups; the probe uses the absolute path,
    // so watch for it by making the import fail loudly if `lsofSkipReason` runs.
    const fixture = join(dir, "import.mjs");
    writeFileSync(
      fixture,
      `import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
const original = childProcess.spawnSync;
const seen = [];
childProcess.spawnSync = (command, ...rest) => { seen.push(command); return original(command, ...rest); };
syncBuiltinESMExports();
await import(${JSON.stringify(new URL("./test-capabilities.ts", import.meta.url).href)});
console.log(JSON.stringify(seen));
`,
    );
    const result = spawnSync(process.execPath, [fixture], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes("lsof"), result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
