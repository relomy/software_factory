import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { probeLaunch } from "./credential-probe.mjs";
import { fakeToken } from "./test-support/fake-token.ts";
import { psAvailable } from "../coordinator/test-capabilities.ts";

// These tests read real process state with /bin/ps. Under a Seatbelt profile
// that denies it, the probe cannot tell a leak from an unreadable process, so
// even the rejection cases would pass for the wrong reason.
const psTest = (name, fn) =>
  test(name, { skip: !psAvailable() && "/bin/ps execution unavailable" }, fn);

// Real preparation, exec boundary, supervisor and product shells; only git,
// npm and the product's test command are fixture runners.
for (const leak of [undefined, "raw", "basic"]) {
  psTest(
    `live launch probe ${leak ? `rejects ${leak} alias leak` : "passes clean handoff"}`,
    () => {
      const root = mkdtempSync(join(tmpdir(), "credential-probe-"));
      const bin = join(root, "bin");
      mkdirSync(bin);
      for (const [name, body] of [
        ["git", '[ "$1" != clone ] || mkdir "$4"'],
        ["npm", ":"],
        ["node", `[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"`],
      ])
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const token = fakeToken();
      try {
        const result = spawnSync(
          "sh",
          [resolve("scripts/prepare-product-ci.sh"), "pin"],
          {
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              RUNNER_TEMP: root,
              GITHUB_WORKSPACE: process.cwd(),
              GITHUB_SERVER_URL: "https://example.test",
              GITHUB_REPOSITORY: "owner/repo",
              PRODUCT_CHECKOUT_TOKEN: token,
              CREDENTIAL_PROBE: "true",
              ...(leak
                ? {
                    UNRELATED_ALIAS:
                      leak === "raw"
                        ? token
                        : Buffer.from(`x-access-token:${token}`).toString(
                            "base64",
                          ),
                  }
                : {}),
            },
            encoding: "utf8",
            timeout: 15000,
          },
        );
        assert.equal(
          result.status,
          leak ? 1 : 0,
          result.stdout + result.stderr,
        );
        assert.equal(
          result.stdout,
          `supervisor ${leak ? "fail" : "pass"}\nproduct ${leak ? "fail" : "pass"}\n`,
        );
        // The diagnostic names the failed check, never a value.
        const failed = leak === "raw" ? "token" : "basic";
        for (const role of ["supervisor", "product"]) {
          const line = `${role} check failed: ${failed}-fingerprint`;
          assert.equal(result.stderr.includes(line), Boolean(leak));
        }
        assert.ok(!result.stdout.includes(token));
        assert.ok(!result.stderr.includes(token));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
}

for (const [label, token, accepted] of [
  ["15-byte", "a".repeat(15), false],
  ["16-byte", "a".repeat(16), true],
  ["long random", fakeToken(), true],
]) {
  test(`proof capture ${accepted ? "accepts" : "refuses"} a ${label} token`, () => {
    const root = mkdtempSync(join(tmpdir(), "credential-capture-"));
    try {
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
      const result = spawnSync(
        process.execPath,
        [resolve("scripts/credential-probe.mjs"), "--capture", root],
        {
          env: {
            PRODUCT_CHECKOUT_TOKEN: token,
            GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
          },
          encoding: "utf8",
        },
      );
      const proof = join(root, ".credential-proof");
      assert.equal(result.status, accepted ? 0 : 1, result.stderr);
      assert.equal(existsSync(proof), accepted);
      if (!accepted) {
        // The diagnostic names the failed check, never a value.
        for (const role of ["supervisor", "product"])
          assert.ok(
            result.stderr.includes(`${role} check failed: token-too-short`),
          );
        assert.equal(result.stdout, "supervisor fail\nproduct fail\n");
      }
      for (const value of [token, basic])
        assert.ok(!(result.stdout + result.stderr).includes(value));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

psTest(
  "real process inspection fails closed on absent env, identity, process or inspection",
  async () => {
    const marker = "a".repeat(64);
    const auth = [fakeToken(), fakeToken()].map((value) => ({
      length: Buffer.byteLength(value),
      hash: createHash("sha256").update(value).digest("hex"),
    }));
    for (const environment of [
      { CREDENTIAL_PROBE_MARKER: marker },
      {},
      { CREDENTIAL_PROBE_MARKER: marker, PRODUCT_CHECKOUT_TOKEN: "" },
    ]) {
      const child = spawn(
        process.execPath,
        [
          "-e",
          'console.log("ready");setInterval(()=>{},1000)',
          "fixture-script",
          "argument",
        ],
        {
          env: environment,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await new Promise((done) => child.stdout.once("data", done));
        const options = {
          pid: child.pid,
          parent: process.pid,
          script: "fixture-script",
          marker,
          proof: { marker, auth },
          ps: (args) =>
            execFileSync("/bin/ps", args, {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            }),
        };
        assert.equal(
          probeLaunch(options),
          Object.keys(environment).length === 1,
        );
        assert.equal(
          probeLaunch({ ...options, script: "wrong-process" }),
          false,
        );
        assert.equal(probeLaunch({ ...options, parent: 1 }), false);
        assert.equal(
          probeLaunch({
            ...options,
            ps: () => {
              throw new Error("uninspectable");
            },
          }),
          false,
        );
        const ended = new Promise((done) => child.once("close", done));
        child.kill();
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await ended;
        assert.equal(probeLaunch(options), false);
      } finally {
        child.kill();
      }
    }
  },
);
