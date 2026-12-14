// prepare-product-ci.sh at the cancellation hold: cancellation from the Actions shell cleans the task workspace,
// and the opt-in hold is signalled and independently verified after cleanup.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { count, fields } from "../coordinator/shape-parsers.ts";
import { psTest } from "./task-workspace-fixture.ts";
import { fakeToken } from "./test-support/fake-token.ts";

test("Actions shell cancellation cleans the task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "actions-signal-"));
  const record = join(root, "record.json");
  const workflow = readFileSync(
    ".github/workflows/manual-product-ci.yml",
    "utf8",
  );
  const command = workflow.match(
    /^        run: (.*prepare-product-ci\.sh.*)$/m,
  )?.[1];
  assert.ok(command !== undefined);
  const shellFile = join(root, "step.sh");
  writeFileSync(shellFile, command);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of [
    ["git", '[ "$1" != clone ] || mkdir "$4"'],
    ["npm", ":"],
    ["node", `[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"`],
  ] satisfies [string, string][]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const child = spawn("sh", ["-e", shellFile], {
    env: {
      ...process.env,
      RUNNER_TEMP: root,
      TASK_RECORD: record,
      GITHUB_WORKSPACE: process.cwd(),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      CANCELLATION_HOLD: "true",
      PRODUCT_CHECKOUT_TOKEN: "fixture",
      GITHUB_SERVER_URL: "https://example.test",
      GITHUB_REPOSITORY: "owner/repo",
      PATH: `${bin}:${process.env.PATH}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.on("data", (data: Buffer) => {
    diagnostics += data;
  });
  try {
    await new Promise<void>((fulfill, reject) => {
      child.stdout.on("data", (data: Buffer) => {
        if (data.toString().includes("phase cancellation-hold")) fulfill();
      });
      child.once("close", () =>
        reject(new Error("hold not reached: " + diagnostics)),
      );
    });
    const ended = new Promise((fulfill) => child.once("exit", fulfill));
    child.kill("SIGINT");
    let timeout;
    try {
      await Promise.race([
        ended,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("shell did not exit")),
            8000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const verified = spawnSync(
      process.execPath,
      [resolve("scripts/verify-workspace.mjs"), record, "123.1"],
      { encoding: "utf8" },
    );
    assert.equal(verified.status, 0, verified.stderr + diagnostics);
  } finally {
    try {
      const saved = fields(JSON.parse(readFileSync(record, "utf8")), "record");
      process.kill(-count(saved.group, "group"), "SIGKILL");
    } catch {}
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

psTest(
  "opt-in product hold is signalled and independently verified after cleanup",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hold-test-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const [name, body] of [
      ["git", '[ "$1" != clone ] || mkdir "$4"'],
      ["npm", ":"],
      ["node", `[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"`],
    ] satisfies [string, string][]) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const record = join(root, "record.json");
    const child = spawn(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          TASK_RECORD: record,
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          CANCELLATION_HOLD: "true",
          CREDENTIAL_PROBE: "true",
          // A runner-like ref that echoes a common word ("fixtures"). The probe
          // fingerprints the token against every window of the launch env, so a
          // short dictionary-word token would match the ref and fail the probe.
          GITHUB_HEAD_REF: "fix/unattended-hook-and-longpath-fixtures", // oxlint-disable-line standards/no-untracked-test-input -- the fixture sets the CI-only variable for the child it launches
          PRODUCT_CHECKOUT_TOKEN: fakeToken(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PATH: `${bin}:${process.env.PATH}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let diagnostics = "";
    child.stderr.on("data", (data: Buffer) => {
      diagnostics += data;
    });
    let output = "";
    try {
      await new Promise<void>((fulfill, reject) => {
        child.stdout.on("data", (data: Buffer) => {
          output += data;
          if (data.toString().includes("phase cancellation-hold")) fulfill();
        });
        child.once("close", (code, signal) =>
          reject(
            new Error(
              `hold not reached (code ${code}, signal ${signal}); stdout: ${output}; stderr: ${diagnostics}`,
            ),
          ),
        );
      });
      const ended = new Promise((fulfill) => child.once("close", fulfill));
      child.kill("SIGTERM");
      assert.equal(await ended, 143, diagnostics);
      const verified = spawnSync(
        process.execPath,
        [resolve("scripts/verify-workspace.mjs"), record, "123.1"],
        { encoding: "utf8" },
      );
      assert.equal(verified.status, 0, verified.stderr);
      for (const identity of [undefined, "456.1"]) {
        const args = [resolve("scripts/verify-workspace.mjs"), record];
        if (identity) args.push(identity);
        const rejected = spawnSync(process.execPath, args, {
          encoding: "utf8",
        });
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /invalid record/);
      }
    } finally {
      child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  },
);
