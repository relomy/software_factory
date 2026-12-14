import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertReportedFiles,
  assessReport,
  summaryMarkdown,
  undetectedMutations,
} from "./mutation.ts";

const report = (...statuses: string[]) => ({
  files: {
    "scripts/a.mjs": { mutants: statuses.map((status) => ({ status })) },
  },
});

test("scoring counts only kills and every other outcome stays in the denominator", () => {
  const result = assessReport({
    files: {
      "a.mjs": {
        mutants: [
          { status: "Killed" },
          { status: "Killed" },
          { status: "Survived" },
          { status: "NoCoverage" },
          { status: "CompileError" },
          { status: "Timeout" },
          { status: "RuntimeError" },
          { status: "Ignored" },
        ],
      },
      "b.mjs": { mutants: [{ status: "Killed" }] },
    },
  });
  assert.deepEqual(result, {
    killed: 3,
    survived: 1,
    uncovered: 1,
    invalid: 1,
    timedOut: 1,
    infrastructure: 2,
    total: 9,
    score: (100 * 3) / 9,
    passed: false,
  });
  assert.equal(assessReport({ files: {} }).score, 0);
  assert.equal(assessReport({ files: {} }).total, 0);
});

test("the 80% threshold is inclusive and invalid, timeout and infrastructure outcomes always fail", () => {
  const nine = ["Killed", "Killed", "Killed", "Killed", "Killed", "Killed"];
  assert.equal(
    assessReport(report(...nine, "Killed", "Killed", "Survived", "Survived"))
      .score,
    80,
  );
  assert.equal(
    assessReport(report(...nine, "Killed", "Killed", "Survived", "Survived"))
      .passed,
    true,
  );
  assert.equal(
    assessReport(report(...nine, "Killed", "Survived", "Survived", "Survived"))
      .passed,
    false,
  );
  const many = Array<string>(99).fill("Killed");
  for (const status of ["CompileError", "Timeout", "RuntimeError"])
    assert.equal(assessReport(report(...many, status)).passed, false, status);
  assert.equal(assessReport(report(...many, "NoCoverage")).passed, true);
});

test("surviving and uncovered mutations are listed with location and replacement", () => {
  const location = {
    start: { line: 1, column: 2 },
    end: { line: 1, column: 3 },
  };
  const mutants = (path: string) => ({
    [path]: {
      mutants: [
        { id: "1", status: "Killed", location, replacement: "x" },
        { id: "2", status: "Survived", location, replacement: "y" },
        { id: "3", status: "NoCoverage", location, replacement: "z" },
        { id: "4", status: "Timeout", location, replacement: "w" },
      ],
    },
  });
  assert.deepEqual(undetectedMutations({ files: mutants("a.mjs") }), [
    { path: "a.mjs", id: "2", status: "Survived", location, replacement: "y" },
    {
      path: "a.mjs",
      id: "3",
      status: "NoCoverage",
      location,
      replacement: "z",
    },
  ]);
});

test("reported files must match the selection exactly", () => {
  const files = (...names: string[]) => ({
    files: Object.fromEntries(names.map((name) => [name, { mutants: [] }])),
  });
  assertReportedFiles(files("a.mjs", "b.mjs"), ["b.mjs", "a.mjs"]);
  assert.throws(
    () => assertReportedFiles(files("a.mjs"), ["a.mjs", "b.mjs"]),
    /differ/,
  );
  assert.throws(
    () => assertReportedFiles(files("a.mjs", "c.mjs"), ["a.mjs"]),
    /differ/,
  );
});

test("summary names the commit, base, files, counts and the first twenty survivors", () => {
  const undetected = Array.from({ length: 25 }, (_, id) => ({ id }));
  const text = summaryMarkdown({
    status: "failed",
    mode: "diff",
    assessedCommit: "HEADSHA",
    comparisonBase: "BASESHA",
    snapshotDigest: "DIGEST",
    files: ["scripts/a.mjs"],
    score: 12.345,
    killed: 1,
    survived: 2,
    uncovered: 3,
    invalid: 4,
    timedOut: 5,
    infrastructure: 6,
    coverage: "COVERAGE",
    elapsedMs: 99,
    undetected,
  });
  for (const expected of [
    "Mutation gate: failed",
    "Mode: diff",
    "Assessed commit: HEADSHA",
    "Comparison base: BASESHA",
    "Snapshot SHA-256: DIGEST",
    'Selected files: ["scripts/a.mjs"]',
    "Score: 12.35%; killed 1, survived 2, uncovered 3, invalid 4, timed out 5, infrastructure 6.",
    "Coverage: COVERAGE",
    "Elapsed: 99ms",
  ])
    assert.ok(text.includes(expected), expected);
  assert.equal(
    (JSON.parse(text.split("```json\n")[1]!.split("\n```")[0]!) as unknown[])
      .length,
    20,
  );
  const explicit = summaryMarkdown({
    status: "passed",
    mode: "paths",
    comparisonBase: null,
    paths: ["scripts/a.mjs"],
    files: ["scripts/a.mjs"],
  });
  assert.ok(explicit.includes("Mode: paths"));
  assert.ok(explicit.includes("Comparison base: none"));
  assert.ok(explicit.includes('Explicit paths: ["scripts/a.mjs"]'));
  assert.ok(!text.includes("Explicit paths:"));
  const none = summaryMarkdown({
    status: "no-targets",
    message: "No production mutation targets were selected",
  });
  assert.ok(none.includes("No production mutation targets were selected"));
  assert.ok(!none.includes("Score:"));
  assert.ok(none.includes("```json\n[]\n```"));
});

test("an empty report fails and a summary without a score still renders", () => {
  assert.equal(assessReport({ files: {} }).passed, false);
  assert.equal(
    assessReport({ files: { "a.mjs": { mutants: [] } } }).passed,
    false,
  );
  assert.ok(
    summaryMarkdown({ status: "error" }).startsWith("Mutation gate: error"),
  );
});

test("score counts only kills and fails closed on invalid, timeout and infrastructure outcomes", () => {
  // oxlint-disable-next-line no-shadow -- the moved test keeps its own report helper, identical to the module's.
  const report = (...statuses: string[]) => ({
    files: {
      "scripts/a.mjs": { mutants: statuses.map((status) => ({ status })) },
    },
  });
  assert.equal(assessReport(report("Killed")).passed, true);
  for (const status of [
    "Survived",
    "NoCoverage",
    "Timeout",
    "CompileError",
    "RuntimeError",
    "Pending",
  ]) {
    const result = assessReport(report("Killed", status));
    assert.equal(result.passed, false, status);
    assert.equal(result.killed, 1);
    assert.equal(result.score, 50);
  }
  assert.equal(assessReport(report()).passed, false);
  assert.equal(
    assessReport(report("Killed", "Killed", "Killed", "Killed", "Survived"))
      .passed,
    true,
  );
  for (const status of ["Timeout", "CompileError", "RuntimeError", "Pending"]) {
    const result = assessReport(
      report("Killed", "Killed", "Killed", "Killed", status),
    );
    assert.equal(result.score, 80);
    assert.equal(result.passed, false, status);
  }
});
