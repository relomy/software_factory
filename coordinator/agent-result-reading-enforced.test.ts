// An enforced turn (one whose provider was given the phase's result schema) ends in a bare JSON object, `{"report":
// {...}}`, not a <factory-result> block. `readAgentResult` reads that object into the same three kinds, with the same
// output a block with the same content gives, and still reads a block for a turn that has no such object.
import assert from "node:assert/strict";
import test from "node:test";
import { readAgentResult } from "./agent-result-reading.ts";

const REPORT = {
  result: "implemented",
  summary: "Added the loader.",
  choices: ["a"],
  prTitle: "feat: load",
  prSummary: "Change\n\n```text\nsave\n```",
  prEvidence: "Before and after",
  prMergeDanger: "Door and scope",
};
const enforced = (report: unknown) => JSON.stringify({ report });
const block = (value: unknown) =>
  `<factory-result>${JSON.stringify(value)}</factory-result>`;

test("a schema-valid result is read as the same output a block with that content gives", () => {
  const fromSchema = readAgentResult(enforced(REPORT), "implementation");
  const fromBlock = readAgentResult(block(REPORT), "implementation");
  assert.equal(fromSchema.kind, "valid");
  assert.deepEqual(fromSchema.output, REPORT);
  assert.deepEqual(fromSchema.output, fromBlock.output);
});

test("Codex's turn, prose then the object with no separator, is read from the object", () => {
  const stdout = `I’ll run \`echo {x}\` now.{ not json }${enforced(REPORT)}`;
  const read = readAgentResult(stdout, "implementation");
  assert.equal(read.kind, "valid");
  assert.deepEqual(read.output, REPORT);
});

test("members a provider filled with null are dropped, so an absent field reads as absent", () => {
  const read = readAgentResult(
    enforced({ result: "blocked", blocker: "Stuck", summary: null }),
    "implementation",
  );
  assert.equal(read.kind, "valid");
  assert.deepEqual(read.output, { result: "blocked", blocker: "Stuck" });
});

test("a report that fails the shape check is invalid, with the shape check's own text", () => {
  const read = readAgentResult(
    enforced({ result: "blocked", blocker: " " }),
    "implementation",
  );
  assert.equal(read.kind, "invalid");
  assert.equal(
    read.error,
    'implementation blocked result needs a non-empty "blocker"',
  );
});

test("a braced string that quotes a closing tag or a nested object does not end the read early", () => {
  const report = {
    ...REPORT,
    summary: 'See {"report":{"result":"blocked"}} and </factory-result>.',
  };
  const read = readAgentResult(`prose {${enforced(report)}`, "implementation");
  assert.equal(read.kind, "valid");
  assert.equal(
    (read.output as Record<string, unknown>).summary,
    report.summary,
  );
});

test("an object without a report member is not an enforced result: the turn is read as before", () => {
  assert.equal(
    readAgentResult('{"result":"implemented"}', "implementation").kind,
    "missing",
  );
  assert.equal(readAgentResult(block(REPORT), "implementation").kind, "valid");
  assert.equal(
    readAgentResult(
      `${block({ result: "blocked", blocker: "b" })} then ${enforced(REPORT)}`,
      "implementation",
    ).kind,
    "valid",
  );
});

test("a report that is not an object is invalid", () => {
  for (const report of [null, [], "x", 7]) {
    const read = readAgentResult(enforced(report), "implementation");
    assert.equal(read.kind, "invalid", JSON.stringify(report));
    assert.match(read.error ?? "", /report/u);
  }
});

test("prose with no object, as Claude ends a turn it could not make schema-valid, is missing", () => {
  const read = readAgentResult(
    "The StructuredOutput tool rejected my output; I cannot proceed.",
    "implementation",
  );
  assert.equal(read.kind, "missing");
});

test("the raw object is kept as the read's block, for the phase evidence", () => {
  const read = readAgentResult(`prose${enforced(REPORT)}`, "implementation");
  assert.deepEqual(read.blocks, [enforced(REPORT)]);
});

test("a <factory-result> block drops its null members the same way, so a question with null summary and blocker is valid", () => {
  const question = {
    result: "question",
    questions: ["Which one?"],
    blocker: null,
    summary: null,
    details: null,
  };
  const fromBlock = readAgentResult(block(question), "review");
  assert.equal(fromBlock.kind, "valid");
  assert.deepEqual(fromBlock.output, {
    result: "question",
    questions: ["Which one?"],
  });
  assert.deepEqual(
    fromBlock.output,
    readAgentResult(enforced(question), "review").output,
  );
});

test("a read says whether its result came from the enforced object or from a block", () => {
  const result = { result: "reviewed", findings: [] };
  assert.equal(
    readAgentResult(JSON.stringify({ report: result }), "review-list").source,
    "envelope",
  );
  assert.equal(
    readAgentResult(
      `<factory-result>${JSON.stringify(result)}</factory-result>`,
      "review-list",
    ).source,
    "block",
  );
  assert.equal(readAgentResult("prose only", "review-list").source, "none");
});
