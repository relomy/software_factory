// The turns of a review after its list (ADR 0019, 0021) and the tokens the run record gives the phase (#1449). A settle,
// fix, repair or description turn that ends without returning leaves the tokens not reported, whether the review goes
// on without it or the deadline ends the phase; one that returns is counted, once.
import assert from "node:assert/strict";
import test from "node:test";
import type { FixChecksVerdict } from "./review-fix-checks.ts";
import {
  crash,
  cutOff,
  DEADLINE,
  phaseTokens,
  sessionTokens,
  type ScriptedTurn,
} from "./resumed-turn-fixtures.ts";
import {
  finding,
  FIXED,
  fixed,
  list,
  settled,
  suspicion,
} from "./sandcastle-runner-pr-review-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";

const REPAIRED = "6".repeat(40);
const OUTCOME = { number: 1, status: "fixed", commit: FIXED };
const says = (reply: string) => (): string => reply;
const commits =
  (head: string, reply: string): ScriptedTurn =>
  ({ commit }) => {
    commit(head);
    return reply;
  };
const PROSE = says("Reviewed. The retry loop never stops.");
const CHECK = says("Point 1 is not met.\nMet: 2.");
const CONFIRMED = says(list(finding()));
const FIX = commits(FIXED, fixed(OUTCOME));
const DESCRIPTION = {
  prSummary: "Stops the retry loop.\n\n```text\nretry -> stop\n```",
  prEvidence: "The new test fails before and passes after.",
  prMergeDanger: "**Door:** two-way\n\n**Blast Radius:** retries",
};
const described = (prSummary: string) =>
  block(
    JSON.stringify({
      result: "fixed",
      outcomes: [OUTCOME],
      ...DESCRIPTION,
      prSummary,
    }),
  );
const BAD_DESCRIPTION = commits(FIXED, described("No sketch here."));

const pullRequest = (turns: ScriptedTurn[]) => {
  // The checks fail on the fix commit, which asks for the repair, and pass on the repair's.
  const failed: FixChecksVerdict = {
    passed: false,
    kind: "introduced",
    finding: "src/a.ts is too long",
    output: "src/a.ts is too long",
  };
  return phaseTokens("review", turns, {
    prReview: true,
    commits: [FIXED, REPAIRED],
    checkFixes: async (head) => (head === FIXED ? failed : { passed: true }),
  });
};
const implement = (turns: ScriptedTurn[]) =>
  phaseTokens("review", turns, { commits: [FIXED] });

// Each later turn of each review, with the turns that lead to it.
const LATER = [
  [
    "a pull request review's settle turn",
    pullRequest,
    [PROSE, says(list(suspicion()))],
  ],
  ["a pull request review's fix turn", pullRequest, [PROSE, CONFIRMED]],
  ["a pull request review's repair turn", pullRequest, [PROSE, CONFIRMED, FIX]],
  ["an implement review's fix turn", implement, [PROSE, CHECK, CONFIRMED]],
  [
    "an implement review's description turn",
    implement,
    [PROSE, CHECK, CONFIRMED, BAD_DESCRIPTION],
  ],
] as const;

for (const [name, review, before] of LATER) {
  test(`${name} that throws leaves the review standing and its tokens not reported`, async () => {
    const { result, error, tokens, unspent } = await review([...before, crash]);
    assert.equal(error, undefined);
    assert.equal(result?.result, "reviewed");
    assert.equal(unspent, 0);
    assert.equal(tokens, "not-reported");
  });

  test(`${name} cut off by the deadline ends the phase with the deadline and its tokens not reported`, async () => {
    const { error, tokens } = await review([...before, cutOff]);
    assert.equal(String(error), `Error: ${DEADLINE}`);
    assert.equal(tokens, "not-reported");
  });
}

test("a later turn that returns after one that threw does not make the short session count as complete", async () => {
  const { result, tokens, unspent } = await pullRequest([
    PROSE,
    says(list(finding(), suspicion())),
    crash,
    FIX,
    commits(REPAIRED, "done"),
  ]);
  assert.equal(result?.result, "reviewed");
  assert.equal(unspent, 0);
  assert.equal(tokens, "not-reported");
});

test("a pull request review counts its settle, fix and repair turns, once each", async () => {
  const { result, tokens, unspent } = await pullRequest([
    PROSE,
    says(list(suspicion())),
    says(
      settled({
        number: 1,
        status: "confirmed",
        severity: "required",
        reason: "It loops.",
      }),
    ),
    FIX,
    commits(REPAIRED, "done"),
  ]);
  assert.equal(result?.result, "reviewed");
  assert.equal(unspent, 0);
  assert.deepEqual(tokens, sessionTokens(5));
});

test("an implement review counts its fix turn and the correction of its description, once each", async () => {
  const { result, tokens, unspent } = await implement([
    PROSE,
    CHECK,
    CONFIRMED,
    BAD_DESCRIPTION,
    says(described(DESCRIPTION.prSummary)),
  ]);
  assert.equal(result?.result, "reviewed");
  assert.equal(unspent, 0);
  // The standards review's own session adds one turn's usage.
  assert.deepEqual(tokens, {
    input: 20,
    output: 120,
    cacheRead: 60,
    cacheWrite: 80,
    peakContext: 80,
  });
});
