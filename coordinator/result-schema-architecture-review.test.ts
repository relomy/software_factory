// The provider schema of an exploration result with an architecture review's members. Both are nullable, because Codex
// wants every property required, so an ordinary result gives null for them.
import assert from "node:assert/strict";
import test from "node:test";
import { report } from "./fixtures/explore.mjs";
import { schemaAccepts } from "./json-schema-subset-fixtures.ts";
import { phaseResultSchema, unwrapReport } from "./result-schema.ts";
import { resultShapeError } from "./result-shape.ts";

const OPTION = { option: "Merge the loaders", tradeOffs: "One larger module" };
const CANDIDATE = {
  title: "Deepen config loading",
  problemAndEvidence: "Three callers repeat the defaults.",
  options: [OPTION, OPTION],
  openQuestions: "Who owns the overrides?",
};
const REVIEW = {
  ...report,
  candidates: [CANDIDATE],
  areasExamined: ["Config loading: shallow"],
};
const schema = phaseResultSchema("exploration")!;
const accepts = (changes: Record<string, unknown>) =>
  schemaAccepts(schema, { report: { ...REVIEW, ...changes } });
const acceptsCandidate = (changes: Record<string, unknown>) =>
  accepts({ candidates: [{ ...CANDIDATE, ...changes }] });

test("an ordinary result gives null for the review members and reads as it did before them", () => {
  const value = {
    report: { ...report, candidates: null, areasExamined: null },
  };
  assert.equal(schemaAccepts(schema, value), true);
  assert.deepEqual(unwrapReport(value), { result: report });
  assert.equal(resultShapeError("exploration", report), undefined);
});

test("a review result with no, one or two candidates is schema-valid and passes the shape check", () => {
  for (const candidates of [
    [],
    [CANDIDATE],
    [CANDIDATE, { ...CANDIDATE, options: [OPTION, OPTION, OPTION] }],
  ]) {
    assert.equal(accepts({ candidates }), true);
    assert.equal(
      resultShapeError(
        "exploration",
        { ...REVIEW, candidates },
        { architectureReview: true },
      ),
      undefined,
    );
  }
});

test("the schema refuses a third candidate and a candidate with a verdict", () => {
  assert.equal(
    accepts({ candidates: [CANDIDATE, CANDIDATE, CANDIDATE] }),
    false,
  );
  assert.equal(acceptsCandidate({ verdict: "easy-call" }), false);
});

test("the schema refuses fewer than two or more than three options", () => {
  for (const options of [[], [OPTION], [OPTION, OPTION, OPTION, OPTION]])
    assert.equal(acceptsCandidate({ options }), false, `${options.length}`);
});

test("the schema refuses an empty or unbounded title or section", () => {
  for (const [name, limit] of [
    ["title", 200],
    ["problemAndEvidence", 8000],
    ["openQuestions", 4000],
  ] as const)
    for (const bad of ["", " ", "x".repeat(limit + 1)])
      assert.equal(acceptsCandidate({ [name]: bad }), false, name);
  for (const name of ["option", "tradeOffs"])
    for (const bad of ["", "x".repeat(2001)])
      assert.equal(
        acceptsCandidate({ options: [OPTION, { ...OPTION, [name]: bad }] }),
        false,
        name,
      );
});

test("the schema refuses an empty or unbounded Areas examined list", () => {
  for (const areasExamined of [
    [],
    [" "],
    ["x".repeat(501)],
    Array.from({ length: 31 }, () => "a"),
  ])
    assert.equal(accepts({ areasExamined }), false);
});
