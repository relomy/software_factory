import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { oxlintSource, parseOxlintJson } from "./ratchet-oxlint.ts";

// Captured from `oxlint -c .oxlintrc.ratchet.json --format json .`, trimmed to three files.
const captured = readFileSync(
  join(import.meta.dirname, "test-support", "oxlint-max-lines.json"),
  "utf8"
);

test("parses captured oxlint JSON into file and rule pairs", () => {
  assert.deepEqual(parseOxlintJson(captured), [
    { file: "coordinator/review-request.test.mjs", rule: "eslint(max-lines)" },
    {
      file: "scripts/claude-failure-acceptance.test.mjs",
      rule: "eslint(max-lines)",
    },
    { file: "coordinator/gh.test.mjs", rule: "eslint(max-lines)" },
  ]);
});

test("a clean oxlint run has no violations", () => {
  assert.deepEqual(parseOxlintJson('{"diagnostics":[]}'), []);
});

test("rejects output that is not oxlint JSON", () => {
  assert.throws(() => parseOxlintJson("{}"), /no diagnostics/);
  assert.throws(() => parseOxlintJson("not json"));
  assert.throws(
    () => parseOxlintJson('{"diagnostics":[{"message":"x"}]}'),
    /lacks a filename/
  );
});

test("the source runs oxlint on the whole tree without a file list", () => {
  const calls: string[][] = [];
  const source = oxlintSource({
    config: "ratchet.json",
    run: (args) => {
      calls.push(args);
      return captured;
    },
  });
  assert.equal(source(undefined).length, 3);
  assert.deepEqual(calls, [["-c", "ratchet.json", "--format", "json", "."]]);
});

test("the source passes a file list through and skips oxlint for an empty one", () => {
  const calls: string[][] = [];
  const source = oxlintSource({
    config: "ratchet.json",
    run: (args) => {
      calls.push(args);
      return '{"diagnostics":[]}';
    },
  });
  assert.deepEqual(source(["a.mjs", "b.ts"]), []);
  assert.deepEqual(source([]), []);
  assert.deepEqual(calls, [
    ["-c", "ratchet.json", "--format", "json", "a.mjs", "b.ts"],
  ]);
});
