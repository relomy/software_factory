import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertReportedFiles,
  assessReport,
  baselineKind,
  budgetMilliseconds,
  eligible,
  parseEntries,
  strykerConfiguration,
  summaryMarkdown,
  undetectedMutations,
} from "./mutation.mjs";

const report = (...statuses) => ({
  files: {
    "scripts/a.mjs": { mutants: statuses.map((status) => ({ status })) },
  },
});

test("eligibility accepts production modules and rejects test machinery", () => {
  for (const path of [
    "coordinator/cli.mjs",
    "scripts/mutation.mjs",
    "scripts/nested/deep.mjs",
    "coordinator/credential.ts",
  ])
    assert.equal(eligible(path), true, path);
  for (const path of [
    "coordinator/cli.test.mjs",
    "scripts/a.spec.mjs",
    "coordinator/credential.test.ts",
    "scripts/a.spec.ts",
    "scripts/a.d.ts",
    "coordinator/fixtures/x.mjs",
    "coordinator/fixture/x.mjs",
    "scripts/test-support/x.mjs",
    "scripts/tests/x.mjs",
    "scripts/__tests__/x.mjs",
    "coordinator/diagnostics/x.mjs",
    "coordinator/generated/x.mjs",
    "scripts/node_modules/x.mjs",
    "scripts/dist/x.mjs",
    "scripts/build/x.mjs",
    "scripts/coverage/x.mjs",
    "scripts/reports/x.mjs",
    "scripts/a.js",
    "scripts/a.mts",
    "docs/a.mjs",
    "other/a.mjs",
    "scripts.mjs",
    "coordinator/x.sh",
    "xcoordinator/a.mjs",
  ])
    assert.equal(eligible(path), false, path);
  // The runner plugin files are excluded by name, never by a glob.
  for (const name of ["runner", "preload", "reporter"])
    assert.equal(eligible(`scripts/mutation-node-${name}.mjs`), false, name);
  assert.equal(eligible("scripts/mutation-node-other.mjs"), true);
  assert.equal(eligible("coordinator/mutation-node-runner.mjs"), true);
});

test("tree and index entries parse mode, blob and path, and reject conflicts", () => {
  const blob = "a".repeat(40);
  assert.deepEqual(
    parseEntries(`100644 blob ${blob}\tscripts/a b.mjs\u0000`, true),
    [{ mode: "100644", oid: blob, path: "scripts/a b.mjs" }]
  );
  assert.deepEqual(
    parseEntries(
      `100755 ${blob} 0\tscripts/x.mjs\u0000100644 ${blob} 0\ty\u0000`,
      false
    ),
    [
      { mode: "100755", oid: blob, path: "scripts/x.mjs" },
      { mode: "100644", oid: blob, path: "y" },
    ]
  );
  assert.deepEqual(parseEntries("", false), []);
  assert.throws(
    () => parseEntries(`100644 ${blob} 2\tscripts/a.mjs\u0000`, false),
    /index conflicts/
  );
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
    80
  );
  assert.equal(
    assessReport(report(...nine, "Killed", "Killed", "Survived", "Survived"))
      .passed,
    true
  );
  assert.equal(
    assessReport(report(...nine, "Killed", "Survived", "Survived", "Survived"))
      .passed,
    false
  );
  const many = Array(99).fill("Killed");
  for (const status of ["CompileError", "Timeout", "RuntimeError"])
    assert.equal(assessReport(report(...many, status)).passed, false, status);
  assert.equal(assessReport(report(...many, "NoCoverage")).passed, true);
});

test("baseline classification requires a real passing summary", () => {
  const dot = (tests, pass, fail, cancelled = "") =>
    `tests ${tests} · pass ${pass} · fail ${fail} · skipped 0 · todo 0${cancelled}\n`;
  const tap = (tests, pass, fail, stopped) =>
    `# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled ${stopped}\n`;
  assert.equal(baselineKind(dot(3, 3, 0), 0, null), "passed");
  assert.equal(baselineKind(tap(3, 3, 0, 0), 0, null), "passed");
  assert.equal(baselineKind(dot(3, 3, 0, " · cancelled 0"), 0, null), "passed");
  assert.equal(baselineKind(dot(3, 2, 1), 1, null), "test-failure");
  assert.equal(baselineKind(tap(3, 2, 1, 0), 1, null), "test-failure");
  for (const [text, code, signal] of [
    [dot(3, 3, 0), 0, "SIGTERM"],
    [dot(3, 3, 0), 1, null],
    [dot(3, 2, 1), 0, null],
    [dot(3, 2, 1), 2, null],
    [dot(0, 0, 0), 0, null],
    [dot(3, 0, 0), 0, null],
    [dot(3, 3, 0, " · cancelled 1"), 0, null],
    [tap(3, 3, 0, 1), 0, null],
    [dot(3, 3, 0), null, null],
    ["not a summary\n", 0, null],
    ["", 1, null],
  ])
    assert.equal(baselineKind(text, code, signal), "infrastructure", text);
});

test("surviving and uncovered mutations are listed with location and replacement", () => {
  const location = {
    start: { line: 1, column: 2 },
    end: { line: 1, column: 3 },
  };
  const mutants = (path) => ({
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
  const files = (...names) => ({
    files: Object.fromEntries(names.map((name) => [name, { mutants: [] }])),
  });
  assertReportedFiles(files("a.mjs", "b.mjs"), ["b.mjs", "a.mjs"]);
  assert.throws(
    () => assertReportedFiles(files("a.mjs"), ["a.mjs", "b.mjs"]),
    /differ/
  );
  assert.throws(
    () => assertReportedFiles(files("a.mjs", "c.mjs"), ["a.mjs"]),
    /differ/
  );
});

test("Stryker configuration pins policy, timeouts and escapes glob metacharacters", () => {
  const configuration = strykerConfiguration({
    files: ["scripts/a*b?[c]{d}(e).mjs", "scripts/plain.mjs"],
    concurrency: 3,
    reportPath: "/r/mutations.json",
    tempDirectory: "/t/stryker",
  });
  assert.deepEqual(configuration, {
    mutate: ["scripts/a[*]b[?][[]c[]][{]d[}][(]e[)].mjs", "scripts/plain.mjs"],
    testRunner: "native-node",
    coverageAnalysis: "perTest",
    concurrency: 3,
    inPlace: true,
    disableTypeChecks: false,
    timeoutMS: 5000,
    timeoutFactor: 1.5,
    dryRunTimeoutMinutes: 10,
    reporters: ["clear-text", "progress-append-only", "json"],
    jsonReporter: { fileName: "/r/mutations.json" },
    thresholds: { high: 80, low: 80, break: 0 },
    tempDirName: "/t/stryker",
    cleanTempDir: "always",
  });
});

test("Stryker configuration does not prepend @ts-nocheck to sandbox sources", () => {
  // inPlace rewrites the snapshot that test-portability lints; the default
  // disableTypeChecks header trips typescript(ban-ts-comment) in that fixture.
  const configuration = strykerConfiguration({
    files: ["scripts/ratchet.ts"],
    concurrency: 1,
    reportPath: "/r/mutations.json",
    tempDirectory: "/t/stryker",
  });
  assert.equal(configuration.disableTypeChecks, false);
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
    JSON.parse(text.split("```json\n")[1].split("\n```")[0]).length,
    20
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

test("the runtime budget defaults to thirty minutes and rejects unusable values", () => {
  assert.equal(budgetMilliseconds(), 1_800_000);
  assert.equal(budgetMilliseconds("45"), 2_700_000);
  assert.equal(budgetMilliseconds(1), 60_000);
  assert.equal(budgetMilliseconds(360), 21_600_000);
  for (const value of ["0", "361", "-5", "1.5", "abc", "", null])
    assert.throws(
      () => budgetMilliseconds(value),
      /--budget-minutes/,
      String(value)
    );
});

test("eligibility patterns are anchored and match whole directory names", () => {
  for (const path of [
    "coordinator/a.mjs.bak",
    "coordinator/a.mjs/x.txt",
    "xscripts/a.mjs",
    "scripts/a.test.mjs.mjs",
    "scripts/a.testxmjs",
    "scripts/mytests/a.mjs",
    "scripts/fixtures-extra/a.mjs",
  ]) {
    const expected =
      path === "scripts/a.test.mjs.mjs" ||
      path.includes("mytests") ||
      path.includes("fixtures-extra");
    assert.equal(eligible(path), expected, path);
  }
  assert.equal(eligible("scripts/a.testxmjs"), false);
  assert.equal(eligible("scripts/a.testamjs"), false);
  assert.equal(eligible("scripts/a.test.mjs"), false);
  assert.equal(eligible("scripts/a.test.mjsx"), false);
  assert.equal(eligible("scripts/x.mjs/y.mjs"), true);
  assert.equal(eligible("scripts/a\nb.mjs"), true);
  assert.equal(eligible("scripts/x/tests/a.mjs"), false);
  assert.equal(eligible("scripts/testsuite/a.mjs"), true);
  assert.equal(eligible("scripts/a.spec.mjs"), false);
});

test("baseline summaries are matched exactly, line by line", () => {
  const dot = (tests, pass, fail) =>
    `tests ${tests} \u00b7 pass ${pass} \u00b7 fail ${fail} \u00b7 skipped 12 \u00b7 todo 34\n`;
  assert.equal(baselineKind(dot(1225, 1225, 0), 0, null), "passed");
  assert.equal(baselineKind(dot(100, 99, 10), 1, null), "test-failure");
  assert.equal(
    baselineKind(`noise\n${dot(12, 12, 0)}tail\n`, 0, null),
    "passed"
  );
  assert.equal(baselineKind(`x${dot(12, 12, 0)}`, 0, null), "infrastructure");
  assert.equal(
    baselineKind(dot(12, 12, 0).trimEnd() + " extra\n", 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace(" \u00b7 skipped 12", ""), 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("todo 34", "todo x"), 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("skipped 12", "skipped"), 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("tests", "test"), 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("pass", "ok"), 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("fail", "bad"), 0, null),
    "infrastructure"
  );
  assert.equal(baselineKind(dot("x", 12, 0), 0, null), "infrastructure");
  assert.equal(baselineKind(dot(12, "x", 0), 0, null), "infrastructure");
  assert.equal(baselineKind(dot(12, 12, "x"), 0, null), "infrastructure");
  const cancelled = dot(12, 12, 0).trimEnd() + " \u00b7 cancelled 10\n";
  assert.equal(baselineKind(cancelled, 0, null), "infrastructure");
  assert.equal(baselineKind(cancelled.replace("10", "0"), 0, null), "passed");
  assert.equal(
    baselineKind(cancelled.replace("10", "x"), 0, null),
    "infrastructure"
  );
  const tap = (tests, pass, fail, stopped) =>
    `# tests ${tests}\r\n# suites 20\n# pass ${pass}\r\n# fail ${fail}\n# cancelled ${stopped}\n`;
  assert.equal(baselineKind(tap(120, 120, 0, 0), 0, null), "passed");
  assert.equal(baselineKind(tap(120, 110, 10, 0), 1, null), "test-failure");
  assert.equal(baselineKind(tap(120, 120, 0, 10), 0, null), "infrastructure");
  assert.equal(
    baselineKind("x" + tap(12, 12, 0, 0), 0, null),
    "infrastructure"
  );
  assert.equal(
    baselineKind(
      tap(12, 12, 0, 0).replace("# suites 20", "# suites x"),
      0,
      null
    ),
    "infrastructure"
  );
  assert.equal(
    baselineKind(tap(12, 12, 0, 0).replace("# suites 20", "# suites"), 0, null),
    "infrastructure"
  );
  for (const word of ["tests", "suites", "pass", "fail", "cancelled"])
    assert.equal(
      baselineKind(
        tap(12, 12, 0, 0).replace(`# ${word}`, `# no${word}`),
        0,
        null
      ),
      "infrastructure",
      word
    );
  for (const value of ["12", "20"])
    assert.equal(
      baselineKind(tap(12, 12, 0, 0).replace(`${value}`, "x"), 0, null),
      "infrastructure",
      value
    );
});

test("an empty report fails and a summary without a score still renders", () => {
  assert.equal(assessReport({ files: {} }).passed, false);
  assert.equal(
    assessReport({ files: { "a.mjs": { mutants: [] } } }).passed,
    false
  );
  assert.ok(
    summaryMarkdown({ status: "error" }).startsWith("Mutation gate: error")
  );
});
