import assert from "node:assert/strict";
import test from "node:test";
import {
  checkIssueReferences,
  parseIssueReferences,
} from "./pr-issue-references.mjs";

test("accepts closing keywords and explicit non-closing markers in any case", async () => {
  const body = "FIXES #1\ncloses #2\nResolves #3\nRefs #4\nPART OF #5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ marked }) => marked),
    [true, true, true, true, true]
  );
  assert.deepEqual(await checkIssueReferences(body, async () => false), []);
});

test("ignores references in inline, fenced and indented code", () => {
  const body = "See `#1` and ``#2``.\n\n```md\n#3\n```\n\n    #4\n\n#5";
  assert.deepEqual(
    parseIssueReferences(body).map(({ number }) => number),
    [5]
  );
});

test("ignores cross-repository references and pull request numbers", async () => {
  const body = "See owner/repo#1 and #2";
  assert.deepEqual(
    parseIssueReferences(body).map(({ number }) => number),
    [2]
  );
  assert.deepEqual(
    await checkIssueReferences(body, async (number) => number === 2),
    []
  );
});

test("rejects unmarked issue references while allowing no references", async () => {
  assert.deepEqual(
    await checkIssueReferences("Related work: #212", async () => false),
    [212]
  );
  assert.deepEqual(
    await checkIssueReferences("No issue is required.", async () => false),
    []
  );
});
