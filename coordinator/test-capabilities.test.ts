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
