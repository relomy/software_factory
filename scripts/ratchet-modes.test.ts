import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet } from "./ratchet.ts";
import { fakeSource, rule, v } from "./ratchet-fakes.ts";

test("shrink lowers counts, drops fixed entries, and preserves unlisted files", () => {
  const result = runRatchet({
    mode: "shrink",
    files: ["a.mjs"],
    sources: [fakeSource([v("a.mjs")])],
    allowance: { "a.mjs": { [rule]: 4, other: 1 }, "b.mjs": { [rule]: 3 } },
  });
  assert.deepEqual(result.nextAllowance, {
    "a.mjs": { [rule]: 1 },
    "b.mjs": { [rule]: 3 },
  });
});

test("shrink never raises counts or adds files or rules", () => {
  const result = runRatchet({
    mode: "shrink",
    sources: [fakeSource([v("a.mjs"), v("new.mjs", "new-rule")])],
    allowance: { "a.mjs": { [rule]: 1 }, "b.mjs": { [rule]: 2 } },
  });
  assert.deepEqual(result.nextAllowance, { "a.mjs": { [rule]: 1 } });
});

test("transfer clamps to target live counts and report groups violations per rule", () => {
  const sources = [
    fakeSource([v("new.mjs"), v("new.mjs"), v("other.mjs", "other")]),
  ];
  const moved = runRatchet({
    mode: "transfer",
    sources,
    allowance: { "old.mjs": { [rule]: 5 } },
    transfer: { from: "old.mjs", to: "new.mjs" },
  });
  assert.deepEqual(moved.nextAllowance, { "new.mjs": { [rule]: 2 } });
  const report = runRatchet({ mode: "report", sources, allowance: {} });
  assert.deepEqual(report.report, {
    rules: {
      [rule]: { files: 1, violations: 2 },
      other: { files: 1, violations: 1 },
    },
  });
});

test("transfer fails when the target has no live carried violations", () => {
  const result = runRatchet({
    mode: "transfer",
    sources: [fakeSource([])],
    allowance: { "old.mjs": { [rule]: 2 } },
    transfer: { from: "old.mjs", to: "new.mjs" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.nextAllowance, undefined);
  assert.match(result.reason ?? "", /no live violation/);
});

test("transfer reports the moved rules and their counts", () => {
  const result = runRatchet({
    mode: "transfer",
    sources: [fakeSource([v("new.mjs"), v("new.mjs")])],
    allowance: { "old.mjs": { [rule]: 5 } },
    transfer: { from: "old.mjs", to: "new.mjs" },
  });
  assert.deepEqual(result.moved, { [rule]: 2 });
});

test("transfer refuses when the target already has an allowance entry", () => {
  const result = runRatchet({
    mode: "transfer",
    sources: [fakeSource([v("new.mjs"), v("new.mjs"), v("new.mjs")])],
    allowance: { "old.mjs": { [rule]: 3 }, "new.mjs": { [rule]: 1 } },
    transfer: { from: "old.mjs", to: "new.mjs" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.nextAllowance, undefined);
  assert.match(result.reason ?? "", /new\.mjs already has an allowance entry/);
});

test("transfer refuses a missing source", () => {
  const result = runRatchet({
    mode: "transfer",
    sources: [fakeSource([v("new.mjs")])],
    allowance: { "other.mjs": { [rule]: 1 } },
    transfer: { from: "old.mjs", to: "new.mjs" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.nextAllowance, undefined);
  assert.match(result.reason ?? "", /old\.mjs has no allowance entry/);
});

test("transfer refuses when source and target are the same file", () => {
  const result = runRatchet({
    mode: "transfer",
    sources: [fakeSource([v("a.mjs")])],
    allowance: { "a.mjs": { [rule]: 1 } },
    transfer: { from: "a.mjs", to: "a.mjs" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.nextAllowance, undefined);
  assert.match(result.reason ?? "", /same file/);
});
