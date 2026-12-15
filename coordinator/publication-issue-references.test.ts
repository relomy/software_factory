// The shared issue-reference rule and its repair: each repair kind, the two real failures (#992, #994), the
// factory's own `Supersedes` line and the guarantee that a passing body is returned byte for byte.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseIssueReferences,
  repairIssueReferences,
} from "./issue-references.ts";
import { pullRequestBody, repairedBody } from "./publication.ts";

const passes = (body: string) =>
  parseIssueReferences(body).every(({ marked }) => marked);

test("a comma list after Refs or Part of becomes one marker per reference", () => {
  const refs = repairIssueReferences("Refs #1, #2");
  assert.equal(refs.body, "Refs #1. Refs #2.");
  assert.deepEqual(refs.repairs, [
    { original: "Refs #1, #2", repaired: "Refs #1. Refs #2." },
  ]);
  // #992 and #994 failed CI on exactly these lines.
  assert.equal(
    repairIssueReferences("Part of #988, #729.\n").body,
    "Part of #988. Part of #729.\n",
  );
  assert.equal(
    repairIssueReferences("Refs #986, #972.\n").body,
    "Refs #986. Refs #972.\n",
  );
});

test("a comma list after a closing keyword keeps it for the first reference only", () => {
  const { body, repairs } = repairIssueReferences("Fixes #1, #2, #3\n");
  assert.equal(body, "Fixes #1. Refs #2. Refs #3.\n");
  assert.equal(repairs.length, 1);
  assert.ok(passes(body));
});

test("a bare #N gets Refs in front", () => {
  const { body, repairs } = repairIssueReferences("See #7 and #9.\n");
  assert.equal(body, "See Refs #7 and Refs #9.\n");
  assert.deepEqual(repairs, [
    { original: "#7", repaired: "Refs #7" },
    { original: "#9", repaired: "Refs #9" },
  ]);
});

test("a body that passes is unchanged, including code, Blocked by lists and CRLF", () => {
  const body =
    "Closes #1\r\nBlocked by: #2, #3\r\n`#4` and\n```\nRefs #5, #6\n```\nPart of #7.\r\n";
  const result = repairIssueReferences(body);
  assert.equal(result.body, body);
  assert.deepEqual(result.repairs, []);
});

test("a repair in a body with CRLF lands at the right place", () => {
  assert.equal(
    repairIssueReferences("Intro\r\nRefs #1, #2\r\n").body,
    "Intro\r\nRefs #1. Refs #2.\r\n",
  );
});

test("the factory's Supersedes line passes the rule", () => {
  const body = pullRequestBody({
    prBody: "Summary.",
    task: { id: "issue-8" },
    closes: "#8",
    startingCommit: "a",
    commit: "b",
    supersedes: [{ number: 956 }, { number: 962 }],
  });
  assert.match(
    body,
    /Refs #956 \(superseded, closed unmerged\)\. Refs #962 \(superseded, closed unmerged\)\./u,
  );
  assert.ok(passes(body));
  assert.deepEqual(repairIssueReferences(body).repairs, []);
});

test("repairedBody records each repair once as a warning and nothing for a clean body", () => {
  const state: { prBodyRepairs?: string[] } = {};
  assert.equal(repairedBody("Refs #1.", state), "Refs #1.");
  assert.equal(state.prBodyRepairs, undefined);
  const text = "Part of #988, #729.\n";
  assert.equal(repairedBody(text, state), "Part of #988. Part of #729.\n");
  repairedBody(text, state);
  assert.deepEqual(state.prBodyRepairs, [
    `Repaired the pull request body's issue reference: "Part of #988, #729" became "Part of #988. Part of #729".`,
  ]);
});
