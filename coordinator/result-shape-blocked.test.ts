// The `blocked` result of the implementation and correction prompts: the model could not proceed and says why in
// `blocker`. Review has no `blocked` result.
import assert from "node:assert/strict";
import test from "node:test";
import { resultShapeError } from "./result-shape.ts";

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

test("review: blocked is not a review result", () => {
  assert.equal(
    resultShapeError("review", { result: "blocked", blocker: "Stuck." }),
    "Unsupported review result: blocked"
  );
});
