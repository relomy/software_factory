// The review gate module: one field table drives the saved-gate normaliser, the status line and the doc's list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import {
  GATE_FIELD_NAMES,
  reviewGateSentence,
  savedReviewGate,
} from "./review-gate.ts";
import { reviewGateOf } from "./review-findings.ts";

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
    held: false,
  });
  assert.equal(savedReviewGate({ requiredUnresolved: 1 }), null);
  assert.equal(savedReviewGate(null), null);
});

test("the gate a review builds has exactly the table's fields", () => {
  assert.deepEqual(Object.keys(reviewGateOf({})), GATE_FIELD_NAMES);
});

test("the sentence names the six fields it always has", () => {
  const gate = savedReviewGate({ ...OLD_GATE, held: false });
  assert.equal(
    reviewGateSentence(gate!),
    "Required findings unresolved: 1; optional findings declined: 2; inferred criteria deferred: 3; tested criteria downgraded: 0; inferred without a named barrier: 0; held: no.",
  );
});

test("the run-lifecycle doc's Review gate section names every gate field", () => {
  const doc = readFileSync(
    new URL("../docs/coordinator/run-lifecycle.md", import.meta.url),
    "utf8",
  );
  const section =
    doc.slice(doc.indexOf("## Review gate")).split(/\n## /)[0] ?? "";
  for (const name of GATE_FIELD_NAMES)
    assert.ok(section.includes(`\`${name}\``), `doc misses \`${name}\``);
});
