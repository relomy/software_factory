import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ABSENT_CHILD,
  asRoot,
  assertNoValues,
  BASE,
  CHILD,
  COMPLETE,
  INHERITED,
  PUBLIC,
  run,
  SECRET,
  withDir,
  writePrivate,
} from "./with-langfuse-env-fixtures.ts";

// How the env file's lines and permissions are read.

test("an export prefix is accepted", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(file, COMPLETE.replaceAll("LANGFUSE_", "export LANGFUSE_"));
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
  }));

test("an inline hash is part of the value", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    const secret = `${SECRET} # not a comment`;
    writePrivate(file, COMPLETE.replace(SECRET, secret));
    const result = run(file, ["-e", CHILD, secret, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
  }));

test("an empty value counts as missing and warns by key name", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(file, COMPLETE.replace(SECRET, ""));
    const result = run(file, ["-e", ABSENT_CHILD], INHERITED);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes("LANGFUSE_SECRET_KEY"));
    assertNoValues(result, PUBLIC);
  }));

test(
  "a file with mode 000 warns by path and runs without telemetry",
  { skip: asRoot },
  () =>
    withDir((dir) => {
      const file = join(dir, "env");
      writePrivate(file, COMPLETE, 0o000);
      const result = run(file, ["-e", ABSENT_CHILD], INHERITED);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stderr.includes(file));
      assertNoValues(result, SECRET, PUBLIC);
    }),
);

test("a group- or world-readable file warns by path and mode and still loads", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(file, COMPLETE, 0o644);
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(file));
    assert.ok(result.stderr.includes("0644"));
    assertNoValues(result, SECRET, PUBLIC);
  }));

test("a private file does not warn about its mode", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writePrivate(file, COMPLETE);
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  }));

// /etc/hosts is a readable file the test user does not own.
test(
  "a file owned by another user is refused with a warning",
  { skip: asRoot || statSync("/etc/hosts").uid === process.getuid?.() },
  () => {
    const result = run("/etc/hosts", ["-e", ABSENT_CHILD], INHERITED);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes("/etc/hosts"));
    assert.ok(result.stderr.includes("another user"));
  },
);
