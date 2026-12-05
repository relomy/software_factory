// The `blocked` result of the implementation and correction prompts: the model could not proceed and says why in
// `blocker`. Review has no `blocked` result.
import assert from "node:assert/strict";
import test from "node:test";
import { resultShapeError } from "./result-shape.ts";
import { normalizeResult } from "./task-validation.ts";

for (const phase of ["implementation", "correction"])
  test(`${phase}: a blocked result fits with a non-empty blocker, and has an error without one`, () => {
    assert.equal(
      resultShapeError(phase, { result: "blocked", blocker: "Hook rejects." }),
      undefined
    );
    for (const blocker of [undefined, "", "  "])
      assert.equal(
        resultShapeError(phase, { result: "blocked", blocker }),
        `${phase} blocked result needs a non-empty "blocker"`,
        JSON.stringify(blocker)
      );
    assert.equal(
      resultShapeError(phase, { result: "blocked", blocker: 3 }),
      `${phase} blocker must be a string`
    );
  });

for (const phase of ["implementation", "correction"])
  test(`${phase}: a blocked result that also asks questions has an error, because blocked and question are exclusive`, () => {
    const both = {
      result: "blocked",
      blocker: "Hook rejects.",
      questions: ["Which format?"],
    };
    const error = `${phase} blocked result cannot carry "questions"; ask a question instead and give the blocker as context`;
    assert.equal(resultShapeError(phase, both), error);
    assert.throws(() => normalizeResult(phase, both), { message: error });
  });

for (const phase of ["implementation", "correction"])
  test(`${phase}: the engine parses a human stop into its own fields, and nothing of the other kind`, () => {
    assert.deepEqual(
      normalizeResult(phase, { result: "blocked", blocker: "Hook rejects." }),
      { result: "blocked", blocker: "Hook rejects." }
    );
    assert.deepEqual(
      normalizeResult(phase, {
        result: "question",
        questions: ["Which format?"],
        blocker: "Two are documented.",
      }),
      {
        result: "question",
        questions: ["Which format?"],
        blocker: "Two are documented.",
      }
    );
  });

test("review: blocked is not a review result", () => {
  assert.equal(
    resultShapeError("review", { result: "blocked", blocker: "Stuck." }),
    "Unsupported review result: blocked"
  );
});
