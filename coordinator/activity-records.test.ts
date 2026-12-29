// The shared facts about a saved record: its kind, whether it ended, whether it is resolved, and what a saved source
// association must look like. Pure functions, no files or GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { isSourceAssociation } from "./activity.ts";
import { recordEnded, recordResolved } from "./saved-record-end.ts";
import { recordKind, type ExecutionRecord } from "./execution-run.ts";

const explore = (extra = {}) => ({
  kind: "explore",
  taskId: "explore-1",
  terminationReason: "normal",
  ...extra,
});

test("an Explore record is told from an engine record by kind alone", () => {
  assert.equal(recordKind(explore()), "explore");
  assert.equal(recordKind({ status: "running" } as ExecutionRecord), "engine");
  assert.equal(
    recordKind({ kind: "other", status: "failed" } as ExecutionRecord),
    "engine",
  );
});

test("an engine record has ended exactly at a terminal status", () => {
  for (const status of [
    "failed",
    "checks-failed",
    "needs-human",
    "human-review",
    "triage",
    "readiness-complete",
  ])
    assert.equal(recordEnded({ status }), true, status);
  for (const status of ["running", "paused", undefined])
    assert.equal(recordEnded({ status }), false, String(status));
});

test("an Explore record has ended and is resolved only with final-end evidence (abandonment evidence is covered with the Explore abandonment tests)", () => {
  const ended = explore({ finalEndedAt: "2026-11-15T00:00:00.000Z" });
  assert.equal(recordEnded(ended), true);
  assert.equal(recordResolved(ended), true);
  const open = explore();
  assert.equal(recordEnded(open), false);
  assert.equal(recordResolved(open), false);
});

test("a saved association must be exactly a valid repository and positive issue", () => {
  assert.equal(isSourceAssociation({ repo: "o/r", issue: 7 }), true);
  assert.equal(isSourceAssociation({ repo: "O/R", issue: 7 }), true);
  for (const bad of [
    null,
    "o/r#7",
    [],
    { repo: "o/r" },
    { repo: "o/r", issue: 0 },
    { repo: "o/r", issue: 1.5 },
    { repo: "not a repo", issue: 7 },
    { repo: "o/r", issue: 7, extra: true },
  ])
    assert.equal(isSourceAssociation(bad), false, JSON.stringify(bad));
});
