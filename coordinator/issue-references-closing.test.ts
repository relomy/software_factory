// `firstClosingReference`: the issue a pull request body closes in its own repository, which review admission reads
// as the review's source issue when no association was saved.
import assert from "node:assert/strict";
import test from "node:test";
import { firstClosingReference } from "./issue-references.ts";

const REPO = "Owner/Repo";
const first = (body: string) => firstClosingReference(body, REPO);

test("a closing keyword takes its issue whatever the case or form", () => {
  assert.equal(first("Fixes #5"), 5);
  assert.equal(first("fixed #6"), 6);
  assert.equal(first("CLOSES #7"), 7);
  assert.equal(first("Resolved #8"), 8);
});

test("a colon or bold markers after the keyword still count", () => {
  assert.equal(first("Fixes: #9"), 9);
  assert.equal(first("**Fixes** #10"), 10);
  assert.equal(first("**Fixes:** #11"), 11);
});

test("a same-repository owner/name#N reference counts, in any case", () => {
  assert.equal(first("Fixes owner/repo#12"), 12);
  assert.equal(first("Fixes OWNER/REPO#13"), 13);
});

test("a full same-repository issue URL counts, in any case", () => {
  assert.equal(first("Fixes https://github.com/Owner/Repo/issues/14"), 14);
  assert.equal(first("Closes https://github.com/owner/repo/issues/15."), 15);
  assert.equal(first("Fixes: https://github.com/OWNER/REPO/issues/16\n"), 16);
});

test("a cross-repository reference is skipped", () => {
  assert.equal(first("Fixes other/repo#5"), undefined);
  assert.equal(
    first("Fixes https://github.com/other/repo/issues/5"),
    undefined,
  );
  assert.equal(first("Fixes other/repo#5\nFixes #6"), 6);
});

test("a pull request URL is ignored", () => {
  assert.equal(first("Fixes https://github.com/owner/repo/pull/5"), undefined);
});

test("a reference in code or a comment is ignored", () => {
  assert.equal(first("`Fixes #1`"), undefined);
  assert.equal(first("```\nFixes #2\n```\n"), undefined);
  assert.equal(first("<!-- Fixes #3 -->"), undefined);
  assert.equal(first("<!-- Fixes #3 -->\nFixes #4"), 4);
});

test("the first same-repository closing reference wins", () => {
  assert.equal(first("Fixes other/repo#1\nCloses #2\nFixes #3"), 2);
});

test("a non-closing marker is ignored", () => {
  assert.equal(first("Refs #4"), undefined);
  assert.equal(first("Part of #4\nBlocked by #5\nRefs #6\nFixes #7"), 7);
});

test("a body with no reference has none", () => {
  assert.equal(firstClosingReference("", REPO), undefined);
  assert.equal(first("Adds a thing."), undefined);
});
