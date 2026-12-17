// The fields an architecture review adds to an exploration result: its proposed candidates and Areas examined.
import assert from "node:assert/strict";
import test from "node:test";
import { report } from "./fixtures/explore.mjs";
import { resultShapeError } from "./result-shape.ts";

const OPTION = { option: "Merge the loaders", tradeOffs: "One larger module" };
const CANDIDATE = {
  title: "Deepen config loading",
  problemAndEvidence: "Three callers repeat the defaults (src/config.ts).",
  options: [OPTION, OPTION],
  openQuestions: "Who owns the environment overrides?",
};
const REVIEW = {
  ...report,
  candidates: [CANDIDATE],
  areasExamined: ["Config loading (`src/config.ts`): shallow"],
};

const reviewError = (changes: Record<string, unknown>) =>
  resultShapeError(
    "exploration",
    { ...REVIEW, ...changes },
    { architectureReview: true },
  );
const candidateError = (changes: Record<string, unknown>) =>
  reviewError({ candidates: [{ ...CANDIDATE, ...changes }] });

test("a review may propose no, one or two candidates, each with two or three options", () => {
  for (const candidates of [
    undefined,
    [],
    [CANDIDATE],
    [CANDIDATE, { ...CANDIDATE, options: [OPTION, OPTION, OPTION] }],
  ])
    assert.equal(reviewError({ candidates }), undefined);
});

test("a review with more than two candidates is rejected", () => {
  assert.match(
    reviewError({ candidates: [CANDIDATE, CANDIDATE, CANDIDATE] })!,
    /at most 2 candidates/u,
  );
  assert.match(
    reviewError({ candidates: "none" })!,
    /candidates must be an array/u,
  );
});

test("a candidate's title and sections must be non-empty and bounded", () => {
  for (const [name, limit] of [
    ["title", 200],
    ["problemAndEvidence", 8000],
    ["openQuestions", 4000],
  ] as const) {
    // The bound counts characters as the provider schema does: one for an astral character.
    assert.equal(candidateError({ [name]: "𝔸".repeat(limit) }), undefined);
    for (const bad of [undefined, "", " \n", 7, "x".repeat(limit + 1)])
      assert.match(
        candidateError({ [name]: bad })!,
        new RegExp(`candidate ${name} must be .*${limit} characters`, "u"),
        `${name} ${String(bad).slice(0, 10)}`,
      );
  }
});

test("a candidate needs two or three options, each with non-empty and bounded trade-offs", () => {
  for (const options of [
    undefined,
    [],
    [OPTION],
    [OPTION, OPTION, OPTION, OPTION],
  ])
    assert.match(candidateError({ options })!, /two or three options/u);
  for (const name of ["option", "tradeOffs"])
    for (const bad of [undefined, " ", "x".repeat(2001)])
      assert.match(
        candidateError({ options: [OPTION, { ...OPTION, [name]: bad }] })!,
        new RegExp(`candidate ${name} must be .*2000 characters`, "u"),
      );
});

test("a review report needs a non-empty, bounded Areas examined list", () => {
  for (const areasExamined of [undefined, [], "parser"])
    assert.match(
      reviewError({ areasExamined })!,
      /non-empty areasExamined list/u,
    );
  assert.match(
    reviewError({ areasExamined: Array.from({ length: 31 }, () => "a") })!,
    /at most 30 areas/u,
  );
  for (const area of [" ", 7, "x".repeat(501)])
    assert.match(
      reviewError({ areasExamined: ["parser", area] })!,
      /area must be .*500 characters/u,
    );
});

test("a candidate carries no verdict, and nothing else it is not asked for", () => {
  assert.match(
    candidateError({ verdict: "easy-call" })!,
    /candidate.*verdict/u,
  );
});

test("a null verdict is rejected for an ordinary Explore and accepted for a review", () => {
  // The schema lets a review send `verdict: null`; the shape check must still demand a real verdict of an ordinary run.
  const lead = { verdict: null, verdictReason: null, keyPoints: null };
  assert.match(
    String(resultShapeError("exploration", { ...report, verdict: null })),
    /verdict must be one of/u,
  );
  assert.equal(
    resultShapeError(
      "exploration",
      { ...REVIEW, ...lead, checksNotRun: null },
      { architectureReview: true },
    ),
    undefined,
  );
});

test("an ordinary exploration ignores the review fields, whatever they hold", () => {
  assert.equal(
    resultShapeError("exploration", {
      ...report,
      candidates: [1, 2, 3],
      areasExamined: [],
    }),
    undefined,
  );
});
