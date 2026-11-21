import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const wrapper = fileURLToPath(
  new URL("./with-langfuse-env.mjs", import.meta.url)
);

// Synthetic values only. The child checks them and exits 0 or 1 without
// printing, so a leaking wrapper is the only way a value reaches the output.
const SECRET = "synthetic-secret-value-0001";
const PUBLIC = "synthetic-public-value-0002";
const BASE = "https://langfuse.example.invalid";

const CHILD = `
const e = process.env;
const ok =
  e.LANGFUSE_ENABLED === "1" &&
  e.LANGFUSE_SECRET_KEY === process.argv[1] &&
  e.LANGFUSE_PUBLIC_KEY === process.argv[2] &&
  e.LANGFUSE_BASE_URL === process.argv[3] &&
  e.UNRELATED_KEY === undefined;
process.exit(ok ? 0 : 1);
`;

const ABSENT_CHILD = `
const e = process.env;
const set = Object.keys(e).filter((k) => k.startsWith("LANGFUSE_"));
process.exit(set.length === 0 ? 0 : 1);
`;

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "with-langfuse-env-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(file, childArgs, inherited = {}) {
  const env = { PATH: process.env.PATH, ...inherited };
  return spawnSync(
    process.execPath,
    [wrapper, file, "--", process.execPath, ...childArgs],
    { encoding: "utf8", env }
  );
}

function assertNoValues(result, ...values) {
  for (const value of values) {
    assert.ok(!result.stdout.includes(value), "stdout leaked a value");
    assert.ok(!result.stderr.includes(value), "stderr leaked a value");
  }
}

test("exports the three keys, enables telemetry and ignores other keys", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writeFileSync(
      file,
      [
        "# a comment",
        `LANGFUSE_SECRET_KEY=${SECRET}`,
        `LANGFUSE_PUBLIC_KEY=${PUBLIC}`,
        `LANGFUSE_BASE_URL=${BASE}`,
        "UNRELATED_KEY=ignored",
        "LANGFUSE_ENABLED=0",
        "",
      ].join("\n")
    );
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
    assertNoValues(result, SECRET, PUBLIC, "ignored");
  }));

test("accepts CRLF lines and one pair of surrounding quotes", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writeFileSync(
      file,
      `LANGFUSE_SECRET_KEY="${SECRET}"\r\nLANGFUSE_PUBLIC_KEY='${PUBLIC}'\r\nLANGFUSE_BASE_URL=${BASE}\r\n`
    );
    const result = run(file, ["-e", CHILD, SECRET, PUBLIC, BASE]);
    assert.equal(result.status, 0, result.stderr);
  }));

test("shell metacharacters in values are data, never executed", () =>
  withDir((dir) => {
    const marker = join(dir, "executed");
    const secret = `a$(touch ${marker});touch ${marker}\`touch ${marker}\`b`;
    const file = join(dir, "env");
    writeFileSync(
      file,
      [
        `LANGFUSE_SECRET_KEY=${secret}`,
        `LANGFUSE_PUBLIC_KEY=${PUBLIC}`,
        `LANGFUSE_BASE_URL=${BASE}`,
        `touch ${marker}`,
        "",
      ].join("\n")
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
    writeFileSync(file, `LANGFUSE_SECRET_KEY=${SECRET}\n`);
    const result = run(file, ["-e", ABSENT_CHILD]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes("LANGFUSE_PUBLIC_KEY"));
    assertNoValues(result, SECRET);
  }));

const INHERITED = {
  LANGFUSE_SECRET_KEY: "inherited-secret-value-0003",
  LANGFUSE_PUBLIC_KEY: "inherited-public-value-0004",
  LANGFUSE_BASE_URL: "https://inherited.example.invalid",
  LANGFUSE_ENABLED: "1",
};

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
    writeFileSync(file, `LANGFUSE_SECRET_KEY=${SECRET}\n`);
    const result = run(file, ["-e", ABSENT_CHILD], INHERITED);
    assert.equal(result.status, 0, result.stderr);
  }));

test("the file's keys replace inherited Langfuse variables", () =>
  withDir((dir) => {
    const file = join(dir, "env");
    writeFileSync(
      file,
      `LANGFUSE_SECRET_KEY=${SECRET}\nLANGFUSE_PUBLIC_KEY=${PUBLIC}\nLANGFUSE_BASE_URL=${BASE}\n`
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
