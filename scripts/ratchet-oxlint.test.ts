import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  oxlintSource,
  oxlintThreadArgs,
  parseOxlintJson,
} from "./ratchet-oxlint.ts";
import { syntaxErrorRule } from "./ratchet.ts";

// Captured from `oxlint --format json`, trimmed to one count-rule error, one
// warning and one error.
const captured = readFileSync(
  join(import.meta.dirname, "test-support", "oxlint-output.json"),
  "utf8",
);

test("parses captured oxlint JSON, warnings and errors alike", () => {
  assert.deepEqual(parseOxlintJson(captured), [
    {
      file: "coordinator/review-request.test.mjs",
      rule: "test/count",
      line: 490,
      column: 7,
      message: "File has too many lines (490).",
    },
    {
      file: "b.mjs",
      rule: "eslint(no-shadow)",
      line: 2,
      column: 19,
      message: "'a' is already declared in the upper scope.",
    },
    {
      file: "b.mjs",
      rule: "eslint(no-self-assign)",
      line: 4,
      column: 16,
      message: "this expression is assigned to itself",
    },
  ]);
});

test("a diagnostic without labels is positioned at the start of the file", () => {
  const [violation] = parseOxlintJson(
    '{"diagnostics":[{"message":"m","code":"c","filename":"f.mjs"}]}',
  );
  assert.deepEqual(violation, {
    file: "f.mjs",
    rule: "c",
    line: 1,
    column: 1,
    message: "m",
  });
});

test("absolute diagnostic paths are mapped to allowance-relative paths", () => {
  const [violation] = parseOxlintJson(
    '{"diagnostics":[{"message":"m","code":"c","filename":"/repo/src/a.ts"}]}',
    "/repo",
  );
  assert.equal(violation?.file, "src/a.ts");
});

test("a clean oxlint run has no violations", () => {
  assert.deepEqual(parseOxlintJson('{"diagnostics":[]}'), []);
});

test("rejects output that is not oxlint JSON", () => {
  assert.throws(() => parseOxlintJson("{}"), /no diagnostics/);
  assert.throws(() => parseOxlintJson("not json"));
});

// A plain Error with exactly this message: a SyntaxError from JSON.parse fails it.
const notJson = (quoted: string) => (error: unknown) =>
  error instanceof Error &&
  error.name === "Error" &&
  error.message === `oxlint output is not JSON: ${quoted}`;

test("non-JSON oxlint output is reported with its start, not a bare SyntaxError", () => {
  assert.throws(
    () => parseOxlintJson("No files found to lint.\n"),
    notJson(JSON.stringify("No files found to lint.\n")),
  );
});

test("the quoted start of non-JSON oxlint output is capped at 200 characters", () => {
  assert.throws(
    () => parseOxlintJson("x".repeat(5000)),
    notJson(JSON.stringify("x".repeat(200))),
  );
});

test("the source runs oxlint on the whole tree without a file list", () => {
  const calls: string[][] = [];
  const source = oxlintSource({
    run: (args) => {
      calls.push(args);
      return captured;
    },
  });
  assert.equal(source(undefined).length, 3);
  assert.deepEqual(calls, [["--format", "json", "."]]);
});

test("the source passes a file list through and skips oxlint for an empty one", () => {
  const calls: string[][] = [];
  const source = oxlintSource({
    run: (args) => {
      calls.push(args);
      return '{"diagnostics":[]}';
    },
  });
  assert.deepEqual(source(["a.mjs", "b.ts"]), []);
  assert.deepEqual(source([]), []);
  assert.deepEqual(calls, [["--format", "json", "a.mjs", "b.ts"]]);
});

test("oxlint gets no thread argument unless RATCHET_OXLINT_THREADS is set", () => {
  assert.deepEqual(oxlintThreadArgs({}), []);
  assert.deepEqual(oxlintThreadArgs({ RATCHET_OXLINT_THREADS: "1" }), [
    "--threads",
    "1",
  ]);
  assert.deepEqual(oxlintThreadArgs({ RATCHET_OXLINT_THREADS: "12" }), [
    "--threads",
    "12",
  ]);
});

test("a malformed RATCHET_OXLINT_THREADS is an error, not a silent default", () => {
  for (const value of ["", "0", "-1", "1.5", "two", " 1"]) {
    assert.throws(
      () => oxlintThreadArgs({ RATCHET_OXLINT_THREADS: value }),
      /RATCHET_OXLINT_THREADS must be a positive integer/,
      JSON.stringify(value),
    );
  }
});

// Captured from `oxlint --format json` (oxlint 1.94.0) on a file with a syntax
// error, trimmed to its diagnostics: a message, filename and labels, no code.
const capturedSyntaxError = readFileSync(
  join(import.meta.dirname, "test-support", "oxlint-syntax-error.json"),
  "utf8",
);

test("a diagnostic without a code is a syntax-error violation", () => {
  assert.deepEqual(parseOxlintJson(capturedSyntaxError), [
    {
      file: "coordinator/publication/git-publisher.ts",
      rule: syntaxErrorRule,
      line: 1,
      column: 14,
      message: "Expected `,` or `)` but found `:`",
    },
  ]);
});

test("a diagnostic without a filename or a message still throws", () => {
  assert.throws(
    () => parseOxlintJson('{"diagnostics":[{"message":"x"}]}'),
    /lacks a filename or message/,
  );
  assert.throws(
    () => parseOxlintJson('{"diagnostics":[{"filename":"a.ts","code":"c"}]}'),
    /lacks a filename or message/,
  );
});
