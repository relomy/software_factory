import assert from "node:assert/strict";
import test from "node:test";
import { bodyAsOfHead } from "./pull-request-body-history.ts";

const base = {
  commitDate: "2026-12-10T12:00:00Z",
  createdAt: "2026-12-10T10:00:00Z",
  author: "bot",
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
    { createdAt: "2026-12-10T11:00:00Z", editor: "bot", body: "early" },
    { createdAt: "2026-12-10T11:30:00Z", editor: "bot", body: "later" },
    { createdAt: "2026-12-11T09:00:00Z", editor: "bot", body: "final" },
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
    { createdAt: "2026-12-11T09:00:00Z", editor: "bot", body: "final" },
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
