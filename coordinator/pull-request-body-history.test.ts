import assert from "node:assert/strict";
import test from "node:test";
import { bodyAsOfHead } from "./pull-request-body-history.ts";

const base = {
  commitDate: "2026-12-10T12:00:00Z",
  createdAt: "2026-12-10T10:00:00Z",
  // REST names an app's pull request author `<app>[bot]`; GraphQL names the same app's edits `<app>`.
  author: "factory-app[bot]",
  currentBody: "final body, the defect is fixed",
};

test("a pull request never edited keeps its body, which is its first", () => {
  assert.deepEqual(bodyAsOfHead({ ...base, edits: [] }), {
    body: base.currentBody,
    source: "as-of-head",
  });
});

test("an edited pull request shows the latest edit made before the commit", () => {
  const edits = [
    { createdAt: "2026-12-10T11:00:00Z", editor: "factory-app", body: "early" },
    { createdAt: "2026-12-10T11:30:00Z", editor: "factory-app", body: "later" },
    { createdAt: "2026-12-11T09:00:00Z", editor: "factory-app", body: "final" },
  ];
  assert.deepEqual(bodyAsOfHead({ ...base, edits }), {
    body: "later",
    source: "as-of-head",
  });
});

test("a pull request opened after the commit had no body before it", () => {
  assert.deepEqual(
    bodyAsOfHead({ ...base, createdAt: "2026-12-10T13:00:00Z", edits: [] }),
    {
      body: "",
      source: "none",
    },
  );
});

test("an edited pull request whose first body is lost shows an empty body, never today's", () => {
  const edits = [
    { createdAt: "2026-12-11T09:00:00Z", editor: "factory-app", body: "final" },
  ];
  assert.deepEqual(bodyAsOfHead({ ...base, edits }), {
    body: "",
    source: "none",
  });
});

test("an edit by someone other than the author is not shown", () => {
  const edits = [
    { createdAt: "2026-12-10T11:00:00Z", editor: "stranger", body: "x" },
  ];
  assert.equal(bodyAsOfHead({ ...base, edits }).source, "none");
});

test("a bot author matches its own edits, whose GraphQL login has no [bot] suffix", () => {
  const edits = [
    { createdAt: "2026-12-10T11:00:00Z", editor: "factory-app", body: "mine" },
  ];
  assert.equal(bodyAsOfHead({ ...base, edits }).body, "mine");
  assert.equal(
    bodyAsOfHead({ ...base, author: "someone", edits }).source,
    "none",
  );
});

test("edits made at the same instant: the author's wins, whatever order the API lists them in", () => {
  // Seen live: the original body (by the app) and a later edit by a person share a createdAt to the second. The
  // person's text is never shown, so the rule prefers the author's edit at a tie instead of going by API order.
  const mine = {
    createdAt: "2026-12-10T11:00:00Z",
    editor: "factory-app",
    body: "original",
  };
  const theirs = {
    createdAt: "2026-12-10T11:00:00Z",
    editor: "person",
    body: "edit",
  };
  for (const edits of [
    [mine, theirs],
    [theirs, mine],
  ])
    assert.deepEqual(bodyAsOfHead({ ...base, edits }), {
      body: "original",
      source: "as-of-head",
    });
});
