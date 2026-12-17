// The review gate module: one field table drives the saved-gate normaliser, the status line and the doc's list.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import type { ReviewFindingSet } from "./review-findings.ts";
import {
  GATE_FIELD_NAMES,
  reviewGateOf,
  reviewGateSentence,
  savedReviewGate,
  type TestFileCheck,
} from "./review-gate.ts";

// The finding set spells the gate's test-file checks itself, so it imports nothing from the gate; typecheck fails here
// when the two spellings drift.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const spelledLikeTheGate: Same<
  NonNullable<ReviewFindingSet["testFileCheck"]>,
  TestFileCheck
> = true;

const OLD_GATE = {
  requiredUnresolved: 1,
  optionalDeclined: 2,
  inferredDeferred: 3,
  allInferred: false,
  testFileCheck: "read",
  held: true,
};

test("a gate saved before downgradedTested and unnamedBarriers reads them as 0 in the status line", () => {
  const text = buildRunReport({
    taskId: "task-1",
    status: "needs-human",
    reasonKind: "unresolved-findings",
    reviewFindings: [],
    reviewCriteria: [],
    reviewGate: OLD_GATE,
  } as never);
  assert.doesNotMatch(text, /undefined/);
  assert.match(
    text,
    /tested criteria downgraded: 0; inferred without a named barrier: 0; held: yes\./,
  );
});

test("savedReviewGate fills each missing field with its default", () => {
  assert.deepEqual(savedReviewGate({ held: false }), {
    findings: null,
    fixed: null,
    requiredUnresolved: 0,
    optionalDeclined: 0,
    inferredDeferred: 0,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    auditMissing: 0,
    auditUnrecordedCommands: 0,
    auditUnchecked: 0,
    auditEmptyTables: 0,
    auditRefutedClaims: 0,
    auditUnresolvedDefects: 0,
    auditCouldNotRun: 0,
    auditRowsWithoutEvidence: 0,
    auditNoRedEvidence: 0,
    repairs: null,
    held: false,
  });
  assert.equal(savedReviewGate({ requiredUnresolved: 1 }), null);
  assert.equal(savedReviewGate(null), null);
});

test("the gate a review builds has exactly the table's fields", () => {
  assert.deepEqual(Object.keys(reviewGateOf({})), GATE_FIELD_NAMES);
});

test("the sentence names the counts and the hold a saved gate carries", () => {
  const gate = savedReviewGate({ ...OLD_GATE, held: false });
  assert.ok(gate);
  assert.equal(
    reviewGateSentence(gate),
    "Required findings unresolved: 1; optional findings declined: 2; inferred criteria deferred: 3; tested criteria downgraded: 0; inferred without a named barrier: 0; held: no.",
  );
});

test("the run-lifecycle doc's Review gate section has a table row for every gate field", () => {
  const doc = readFileSync(
    new URL("../docs/coordinator/run-lifecycle.md", import.meta.url),
    "utf8",
  );
  const section =
    doc.slice(doc.indexOf("## Review gate")).split(/\n## /)[0] ?? "";
  const rows = section.split("\n");
  for (const name of GATE_FIELD_NAMES)
    assert.ok(
      rows.some((row) => new RegExp(`^\\|\\s*\`${name}\`\\s*\\|`).test(row)),
      `doc has no table row for \`${name}\``,
    );
});

const statusLine = (reviewGate: unknown) =>
  buildRunReport({
    taskId: "task-1",
    status: "needs-human",
    reasonKind: "unresolved-findings",
    reviewFindings: [],
    reviewCriteria: [],
    reviewGate,
  } as never);

test("the status line prints nothing for a gate that has no boolean held", () => {
  for (const gate of [{}, { requiredUnresolved: 1 }, { held: "yes" }])
    assert.doesNotMatch(statusLine(gate), /Required findings unresolved/);
});

test("the status line reads a count that is not a count as 0", () => {
  for (const bad of ["x", 1.5, -1, null]) {
    const text = statusLine({ ...OLD_GATE, requiredUnresolved: bad });
    assert.match(text, /Required findings unresolved: 0;/);
    assert.match(text, /optional findings declined: 2;/);
  }
});

test("only the gate module reads a saved gate's test-file check", () => {
  const dirs = ["", "report/"];
  for (const dir of dirs)
    for (const file of readdirSync(new URL(`./${dir}`, import.meta.url))) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      if (file === "review-gate.ts") continue;
      const source = readFileSync(
        new URL(`./${dir}${file}`, import.meta.url),
        "utf8",
      );
      assert.doesNotMatch(
        source,
        /reviewGate\??\.testFileCheck/,
        `${dir}${file} reads the saved test-file check raw`,
      );
    }
});

test("the finding set spells the gate's test-file checks", () => {
  assert.equal(spelledLikeTheGate, true);
});

test("every importer takes the gate's names from the gate module", () => {
  const source = readFileSync(
    new URL("./review-findings.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /export \{[^}]*\} from "\.\/review-gate\.ts"/);
});
