// A reply whose prose names the `<factory-result>` tag before its real block is still read from that block (#1308).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readAgentResult } from "./agent-result-reading.ts";
import {
  PR_REVIEW_FIX,
  PR_REVIEW_LIST,
  PR_REVIEW_SETTLE,
} from "./pr-review-result.ts";

const block = (value: unknown) =>
  `<factory-result>${JSON.stringify(value)}</factory-result>`;
const OPEN_ONLY =
  "It adds that a `<factory-result>` block is still read as the fallback.\n";
const OPEN_AND_CLOSE =
  "End with `<factory-result>...</factory-result>`, as asked.\n";
const fixedOutcomes = {
  result: "fixed",
  outcomes: [{ number: 1, status: "fixed", reason: null, commit: "abc1234" }],
};

const replies = [
  {
    turn: "a pull request review's list",
    phase: PR_REVIEW_LIST,
    result: { result: "reviewed", findings: [] },
  },
  {
    turn: "a pull request review's settle turn",
    phase: PR_REVIEW_SETTLE,
    result: {
      result: "settled",
      outcomes: [{ number: 1, status: "ruled-out", reason: "Guarded." }],
    },
  },
  {
    turn: "a pull request review's fix turn",
    phase: PR_REVIEW_FIX,
    result: fixedOutcomes,
  },
  {
    turn: "an Implement review's fix turn",
    phase: PR_REVIEW_FIX,
    result: {
      ...fixedOutcomes,
      prSummary: null,
      prEvidence: null,
      prMergeDanger: null,
    },
  },
];

for (const { turn, phase, result } of replies)
  for (const [mention, prose] of [
    ["the opening tag", OPEN_ONLY],
    ["both tags", OPEN_AND_CLOSE],
    ["the tag and a brace", "Put `<factory-result>{` before the object.\n"],
    [
      "both tags round braces",
      "End with `<factory-result>{...}</factory-result>`.\n",
    ],
  ] as const)
    test(`${turn} whose prose names ${mention} is read from its block`, () => {
      const read = readAgentResult(`${prose}${block(result)}`, phase);
      assert.deepEqual(
        [read.kind, read.blocks],
        ["valid", [JSON.stringify(result)]],
      );
    });

test("two blocks that both parse are still refused", () => {
  const result = block({ result: "reviewed", findings: [] });
  const read = readAgentResult(`${result}${result}`, PR_REVIEW_LIST);
  assert.equal(read.kind, "invalid");
  assert.equal(read.blocks.length, 2);
});

test("a lone unparsable block keeps its text and its JSON error after a mention", () => {
  const read = readAgentResult(
    `${OPEN_ONLY}<factory-result>{"result":</factory-result>`,
    PR_REVIEW_LIST,
  );
  assert.equal(read.kind, "invalid");
  assert.deepEqual(read.blocks, ['{"result":']);
  assert.match(read.error ?? "", /JSON/u);
});

// A broken attempt beside a valid block is two blocks, as before: which one the model meant is not known.
for (const attempt of [
  '{"result":"reviewed"',
  '\n```json\n{"result":"reviewed"}\n```\n',
  '[{"result":"reviewed"}',
])
  test(`an unparsable attempt ${JSON.stringify(attempt)} before a valid block is still refused`, () => {
    const read = readAgentResult(
      `<factory-result>${attempt}</factory-result>${block({ result: "reviewed", findings: [] })}`,
      PR_REVIEW_LIST,
    );
    assert.equal(read.kind, "invalid");
    assert.equal(read.blocks.length, 2);
  });
