// A phase whose resumed turn ended without returning never reports a partial token count as complete (#1449): the real
// runner reads a first turn's session, its resumed turn throws or is cut off by the deadline, and the run record the
// phase's own evidence handling leaves says the tokens are not reported.
import assert from "node:assert/strict";
import test from "node:test";
import {
  crash,
  cutOff,
  DEADLINE,
  phaseTokens,
  sessionTokens,
} from "./resumed-turn-fixtures.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";

const UNFINISHED = () => "I will move on to the fixes next.";
const REVIEWED = () => "Reviewed.";

// How the resumed turn ends, and the error the phase fails with, which is the run's own: a turn that throws is reported
// as a failed resume, and a deadline stays as it was.
for (const [how, turn, failure] of [
  [
    "throws",
    crash,
    /^Error: Resuming the model after a turn with no valid result failed: Claude invocation failed; [^(]+ \(first turn raw output: \S+\.json\)$/u,
  ],
  [
    "is cut off by the deadline",
    cutOff,
    new RegExp(`^Error: ${DEADLINE}$`, "u"),
  ],
] as const) {
  test(`a Claude Implement phase whose resumed turn ${how} reports its tokens as not reported`, async () => {
    const { error, tokens } = await phaseTokens("implementation", [
      UNFINISHED,
      turn,
    ]);
    assert.match(String(error), failure);
    assert.equal(tokens, "not-reported");
  });

  test(`a Claude Review phase whose check turn ${how} reports its tokens as not reported`, async () => {
    const { error, tokens } = await phaseTokens("review", [REVIEWED, turn]);
    assert.match(String(error), failure);
    assert.equal(tokens, "not-reported");
  });
}

test("a Claude Implement phase whose resumed turn returned counts its session once, both turns in it", async () => {
  const { result, error, tokens } = await phaseTokens("implementation", [
    UNFINISHED,
    () =>
      block(JSON.stringify({ result: "blocked", blocker: "No access to it" })),
  ]);
  assert.equal(error, undefined);
  assert.equal(result?.result, "blocked");
  assert.deepEqual(tokens, sessionTokens(2));
});
