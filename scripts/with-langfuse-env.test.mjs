import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ABSENT_CHILD,
  assertNoValues,
  BASE,
  CHILD,
  INHERITED,
  PUBLIC,
  run,
  SECRET,
  withDir,
  wrapper,
  writePrivate,
} from "./with-langfuse-env-fixtures.ts";

// The wrapper's environment handling and process behavior. Line and permission
// parsing is in with-langfuse-env-file.test.ts.

test("exports the three keys, enables telemetry and ignores other keys", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(
      file,
      [
        "# a comment",
        `LANGFUSE_SECRET_KEY=${SECRET}`,
        `LANGFUSE_PUBLIC_KEY=${PUBLIC}`,
        `LANGFUSE_BASE_URL=${BASE}`,
        "UNRELATED_KEY=ignored",
        "LANGFUSE_ENABLED=0",
        "",
      ].join("\n"),
    );
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
    assertNoValues(result, SECRET, PUBLIC, "ignored");
  }));

test("accepts CRLF lines and one pair of surrounding quotes", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(
      file,
      `LANGFUSE_SECRET_KEY="${SECRET}"\r\nLANGFUSE_PUBLIC_KEY='${PUBLIC}'\r\nLANGFUSE_BASE_URL=${BASE}\r\n`,
    );
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
  }));

test("shell metacharacters in values are data, never executed", () =>
  withDir((dir) => {
    const marker = join(dir, "executed");
    const secret = `a$(touch ${marker});touch ${marker}\`touch ${marker}\`b`;
    const file = join(dir, "env");
    writePrivate(
      file,
      [
        `LANGFUSE_SECRET_KEY=${secret}`,
        `LANGFUSE_PUBLIC_KEY=${PUBLIC}`,
        `LANGFUSE_BASE_URL=${BASE}`,
        `touch ${marker}`,
        "",
      ].join("\n"),
    );
    const result = run(file, ["-e", CHILD, secret, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(marker), false, "file content was executed");
    assertNoValues(result, secret, PUBLIC);
  }));

test("a missing file warns by path only and still runs the command", () =>
  withDir((dir) => {
    const file = join(dir, "absent");
    const result = run(file, ["-e", ABSENT_CHILD]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(file));
    assert.equal(result.stdout, "");
  }));

test("an unreadable path warns and runs without telemetry", () =>
  withDir((dir) => {
    // A directory is readable by name but not as a file.
    const result = run(dir, ["-e", ABSENT_CHILD]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(dir));
  }));

test("an incomplete file warns by key name and runs without telemetry", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(file, `LANGFUSE_SECRET_KEY=${SECRET}\n`);
    const result = run(file, ["-e", ABSENT_CHILD]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes("LANGFUSE_PUBLIC_KEY"));
    assertNoValues(result, SECRET);
  }));

test("a missing file removes inherited Langfuse variables from the command", () =>
  withDir((dir) => {
    const result = run(join(dir, "absent"), ["-e", ABSENT_CHILD], INHERITED);
    assert.equal(result.status, 0, result.stderr);
  }));

test("an unreadable path removes inherited Langfuse variables from the command", () =>
  withDir((dir) => {
    const result = run(dir, ["-e", ABSENT_CHILD], INHERITED);
    assert.equal(result.status, 0, result.stderr);
  }));

test("an incomplete file removes inherited Langfuse variables from the command", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(file, `LANGFUSE_SECRET_KEY=${SECRET}\n`);
    const result = run(file, ["-e", ABSENT_CHILD], INHERITED);
    assert.equal(result.status, 0, result.stderr);
  }));

test("the file's keys replace inherited Langfuse variables", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(
      file,
      `LANGFUSE_SECRET_KEY=${SECRET}\nLANGFUSE_PUBLIC_KEY=${PUBLIC}\nLANGFUSE_BASE_URL=${BASE}\n`,
    );
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE], {
      ...INHERITED,
      LANGFUSE_OTHER: "inherited",
    });
    assert.equal(result.status, 0, result.stderr);
  }));

test("the command's exit status passes through", () =>
  withDir((dir) => {
    const result = run(join(dir, "absent"), ["-e", "process.exit(7)"]);
    assert.equal(result.status, 7);
  }));

test("a call without a command is a usage error", () => {
  const result = spawnSync(process.execPath, [wrapper, "/nowhere"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 2);
});

test("SIGTERM to the wrapper reaches the command", () =>
  withDir(
    (dir) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            wrapper,
            join(dir, "absent"),
            "--",
            process.execPath,
            "-e",
            "process.on('SIGTERM', () => process.exit(42)); console.log('ready'); setTimeout(() => process.exit(1), 10000);",
          ],
          {
            stdio: ["ignore", "pipe", "ignore"],
            env: { PATH: process.env.PATH },
          },
        );
        child.on("error", reject);
        child.stdout.once("data", () => child.kill("SIGTERM"));
        child.on("exit", (code) => {
          try {
            assert.equal(code, 42);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      }),
  ));
