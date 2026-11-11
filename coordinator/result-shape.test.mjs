import assert from "node:assert/strict";
import test from "node:test";
import { resultShapeError } from "./result-shape.mjs";

const PHASES = ["implementation", "review", "correction", "readiness"];
// What each phase prompt promises as a fitting block.
const FITTING = {
  implementation: [
    { result: "implemented", summary: "Done.", choices: ["a"] },
    { result: "question", questions: ["Which one?"], blocker: "Stuck." },
  ],
  correction: [
    { result: "implemented", summary: "Fixed." },
    { result: "question", questions: ["Which one?"] },
  ],
  review: [
    { result: "reviewed", summary: "Spec\n- none" },
    { result: "question", questions: ["Which one?"] },
  ],
  readiness: [
    { result: "ready" },
    { result: "not-ready", reason: "No acceptance criteria." },
    { result: "question", questions: ["Which one?"] },
  ],
};

for (const phase of PHASES) {
  test(`${phase}: a block that fits the shape has no error`, () => {
    for (const value of FITTING[phase])
      assert.equal(resultShapeError(phase, value), undefined, value.result);
  });

  test(`${phase}: JSON that is not an object has an error`, () => {
    for (const value of [[], "x", null, 3, true])
      assert.match(
        resultShapeError(phase, value),
        new RegExp(`^${phase} phase must return a structured object`)
      );
  });

  test(`${phase}: a result the phase does not allow has an error naming it`, () => {
    assert.equal(
      resultShapeError(phase, { result: "bogus" }),
      `Unsupported ${phase} result: bogus`
    );
    assert.equal(
      resultShapeError(phase, {}),
      `Unsupported ${phase} result: undefined`
    );
  });
}

test("synthetic: the review prompt's wrong result approved is not a review result, and the allowed set can be widened", () => {
  assert.equal(
    resultShapeError("review", { result: "approved" }),
    "Unsupported review result: approved"
  );
  assert.equal(
    resultShapeError(
      "review",
      { result: "approved" },
      { allowedResults: ["approved"] }
    ),
    undefined
  );
});

test("synthetic: a question without questions, with an empty array and with an empty string each have their own error", () => {
  for (const phase of PHASES) {
    const [absent, empty, emptyString, notArray] = [
      { result: "question" },
      { result: "question", questions: [] },
      { result: "question", questions: [""] },
      { result: "question", questions: "Which one?" },
    ].map((value) => resultShapeError(phase, value));
    assert.equal(new Set([absent, empty, emptyString, notArray]).size, 4);
    assert.match(absent, /no "questions"/);
    assert.match(empty, /empty array/);
    assert.match(emptyString, /non-empty strings/);
    assert.match(notArray, /must be an array/);
  }
});

test("synthetic: summary and blocker must be strings and choices an array, when present", () => {
  for (const phase of ["implementation", "correction", "review"]) {
    const result = phase === "review" ? "reviewed" : "implemented";
    assert.match(resultShapeError(phase, { result, summary: 3 }), /summary/);
    assert.match(resultShapeError(phase, { result, blocker: {} }), /blocker/);
    assert.match(resultShapeError(phase, { result, choices: "a" }), /choices/);
    assert.equal(
      resultShapeError(phase, { result, summary: "", choices: [] }),
      undefined
    );
  }
});
