import assert from "node:assert/strict";
import test from "node:test";
import { compareInventories, formatReport } from "./test-inventory-diff.ts";
import type { Outcome } from "./test-inventory-reporter.ts";

const t = (name: string, outcome: Outcome = "pass") => ({
  names: name.split(" > "),
  outcome,
});

test("identical inventories have no difference, whatever the order", () => {
  const diff = compareInventories([t("a"), t("S > b")], [t("S > b"), t("a")]);
  assert.deepEqual(diff, { missing: [], added: [] });
});

test("a dropped test is missing and a renamed test is missing plus added", () => {
  assert.deepEqual(compareInventories([t("a"), t("b")], [t("a")]).missing, [
    { names: ["b"], outcome: "pass", count: 1 },
  ]);
  const renamed = compareInventories([t("a")], [t("a2")]);
  assert.deepEqual(renamed.missing, [
    { names: ["a"], outcome: "pass", count: 1 },
  ]);
  assert.deepEqual(renamed.added, [
    { names: ["a2"], outcome: "pass", count: 1 },
  ]);
});

test("a test turned skip or todo differs", () => {
  for (const outcome of ["skip", "todo"] as const) {
    const diff = compareInventories([t("a")], [t("a", outcome)]);
    assert.equal(diff.missing.length, 1);
    assert.deepEqual(diff.added, [{ names: ["a"], outcome, count: 1 }]);
  }
});

test("duplicates are a multiset", () => {
  const diff = compareInventories([t("a"), t("a"), t("a")], [t("a")]);
  assert.deepEqual(diff.missing, [{ names: ["a"], outcome: "pass", count: 2 }]);
  assert.deepEqual(diff.added, []);
});

test("the report prints counts, every difference and the verdict", () => {
  const report = formatReport({
    baseLabel: "origin/main",
    base: [t("a"), t("a"), t("S > b", "skip")],
    head: [t("a"), t("c")],
  });
  assert.equal(report.equal, false);
  assert.match(report.text, /base origin\/main: 3 tests \(1 skip\)/);
  assert.match(report.text, /head working tree: 2 tests/);
  assert.match(report.text, /missing at head \(2\)/);
  assert.match(report.text, /1× \[skip\] S > b/);
  assert.match(report.text, /added at head \(1\)/);
  assert.match(report.text, /1× \[pass\] c/);
});

test("an equal report says so", () => {
  const report = formatReport({
    baseLabel: "b",
    base: [t("a")],
    head: [t("a")],
  });
  assert.equal(report.equal, true);
  assert.match(report.text, /no difference/);
});
