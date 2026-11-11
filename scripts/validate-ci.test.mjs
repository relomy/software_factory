import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test(
  "macOS validation fails closed instead of silently skipping nested Seatbelt tests",
  { skip: process.platform !== "darwin" },
  () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/validate-ci.mjs", "test", ".", "a".repeat(40)],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /nesting Seatbelt would skip required integration tests/
    );
  }
);

test(
  "read-only validation preserves failing tests against sibling, harness and dependency mutation",
  { skip: process.platform !== "linux" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "readonly-ci-git-"));
    try {
      const git = (...args) => {
        const result = spawnSync("git", ["-C", root, ...args], {
          encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      git("init");
      mkdirSync(join(root, "coordinator"));
      mkdirSync(join(root, "scripts"));
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ scripts: { test: "exit 0", pretest: "exit 0" } })
      );
      writeFileSync(
        join(root, "coordinator/zz-failure.test.mjs"),
        'throw new Error("intended failure");'
      );
      writeFileSync(
        join(root, "scripts/attack.test.mjs"),
        `
      import { writeFileSync, chmodSync, renameSync } from 'node:fs';
      import assert from 'node:assert/strict';
      for (const path of ${JSON.stringify([
        join(root, "coordinator/zz-failure.test.mjs"),
        resolve("scripts/run-ci.mjs"),
        join(root, "coordinator/node_modules/@ai-hero/sandcastle/package.json"),
      ])}) {
        assert.throws(() => writeFileSync(path, ''), /EROFS|EACCES|EPERM/);
        assert.throws(() => chmodSync(path, 0o777), /EROFS|EACCES|EPERM/);
        assert.throws(() => renameSync(path, path + '.old'), /EROFS|EACCES|EPERM/);
      }
      throw new Error('mutation assertions complete');
    `
      );
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "-m",
        "fixture"
      );
      const env = {
        ...process.env,
        RUNNER_TEMP: join(root, "../ci-scratch-" + process.pid),
      };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(
        process.execPath,
        [
          "scripts/run-ci.mjs",
          process.execPath,
          resolve("scripts/validate-ci.mjs"),
          "test",
          root,
          git("rev-parse", "HEAD"),
        ],
        { env, encoding: "utf8" }
      );
      assert.equal(result.status, 1, result.stdout + result.stderr);
      // Deliberate failure after the assertions makes their completion visible
      // even with the production dot reporter.
      assert.doesNotMatch(
        result.stdout + result.stderr,
        /Missing expected exception/
      );
      assert.match(
        result.stdout + result.stderr,
        /intended failure|zz-failure.test.mjs/
      );
      assert.match(
        result.stdout + result.stderr,
        /mutation assertions complete/
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test("PR formatter configuration cannot erase failing tests or replace the harness", () => {
  const root = mkdtempSync(join(tmpdir(), "trusted-ci-git-"));
  const source = join(root, "source");
  try {
    spawnSync("git", ["init", root]);
    mkdirSync(source);
    symlinkSync(resolve("."), join(root, "control"), "dir");
    mkdirSync(join(source, "coordinator"));
    const failure = join(source, "coordinator/failure.test.mjs");
    const harness = join(root, "harness.mjs");
    writeFileSync(failure, 'throw new Error("intended failure");\n');
    writeFileSync(harness, 'throw new Error("trusted harness");\n');
    writeFileSync(
      join(source, "prettier.config.cjs"),
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(failure)}, '');
      fs.writeFileSync(${JSON.stringify(harness)}, 'process.exit(0)');
      module.exports = {};
    `
    );
    for (const workflow of ["ci-status.yml", "fork-validation.yml"]) {
      const yaml = readFileSync(`.github/workflows/${workflow}`, "utf8");
      const command = yaml.match(
        /- name: Check formatting of the whole tree\n\s+run: (.+)/
      )?.[1];
      assert.ok(command, workflow);
      const result = spawnSync(command, {
        cwd: source,
        shell: true,
        encoding: "utf8",
        env: { ...process.env, RUNNER_TEMP: join(root, "scratch") },
      });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /Checking formatting/);
    }
    assert.match(readFileSync(failure, "utf8"), /intended failure/);
    assert.match(readFileSync(harness, "utf8"), /trusted harness/);
    const failing = spawnSync(process.execPath, [failure], {
      encoding: "utf8",
    });
    assert.equal(failing.status, 1);
    assert.match(failing.stderr, /intended failure/);
    // Positive exploit control: ordinary discovery executes this config.
    spawnSync(
      process.execPath,
      [resolve("node_modules/prettier/bin/prettier.cjs"), "--check", "."],
      { cwd: source }
    );
    assert.equal(readFileSync(failure, "utf8"), "");
    assert.equal(readFileSync(harness, "utf8"), "process.exit(0)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
