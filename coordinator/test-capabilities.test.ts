import assert from "node:assert/strict";
import test from "node:test";
import {
  psAvailable,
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
