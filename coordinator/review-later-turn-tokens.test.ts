// The turns a review can go on without (ADR 0019, 0021) and the tokens the run record gives the phase (#1449). A
// screenshots, settle, fix, repair, description or retake turn that ends without returning leaves the tokens not reported,
// whether the review goes on or the deadline ends the phase; one that returns is counted, once.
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

const pullRequest = (
  turns: ScriptedTurn[],
  context?: NonNullable<Parameters<typeof phaseTokens>[2]>["context"],
) => {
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
    context,
  });
};
// A browser review asks for its screenshots before the list, and again after a fix that changed the page.
const screenshots = (turns: ScriptedTurn[]) =>
  pullRequest(turns, {
    extraCorrection: () => ({ prompt: "Take the screenshots." }),
  });
const retake = (turns: ScriptedTurn[]) =>
  pullRequest(turns, {
    visualRecheck: {
      beforeFix: async () => {},
      owed: async () => true,
      open: async () => ({
        directory: "/shots/retake",
        names: ["after--a.png"],
      }),
      close: async () => true,
      unchecked: () => {},
    },
  });
const implement = (turns: ScriptedTurn[]) =>
  phaseTokens("review", turns, { commits: [FIXED] });

// Each of these turns, with the turns that lead to it and those the review still takes once it threw.
const LATER = [
  [
    "a Claude browser review's screenshots turn",
    screenshots,
    [PROSE],
    [says(list())],
  ],
  [
    "a Claude pull request review's settle turn",
    pullRequest,
    [PROSE, says(list(suspicion()))],
    [],
  ],
  [
    "a Claude pull request review's fix turn",
    pullRequest,
    [PROSE, CONFIRMED],
    [],
  ],
  [
    "a Claude pull request review's repair turn",
    pullRequest,
    [PROSE, CONFIRMED, FIX],
    [],
  ],
  [
    "a Claude browser review's retake turn",
    retake,
    [PROSE, CONFIRMED, FIX, commits(REPAIRED, "done")],
    [],
  ],
  [
    "a Claude implement review's fix turn",
    implement,
    [PROSE, CHECK, CONFIRMED],
    [],
  ],
  [
    "a Claude implement review's description turn",
    implement,
    [PROSE, CHECK, CONFIRMED, BAD_DESCRIPTION],
    [],
  ],
] as const;

for (const [name, review, before, after] of LATER) {
  test(`${name} that throws leaves the review standing and its tokens not reported`, async () => {
    const { result, error, tokens, unspent } = await review([
      ...before,
      crash,
      ...after,
    ]);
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

test("a later Claude turn that returns after one that threw does not make the short session count as complete", async () => {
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

test("a Claude pull request review counts its settle, fix and repair turns, once each", async () => {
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

test("a Claude implement review counts its fix turn and the correction of its description, once each", async () => {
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
