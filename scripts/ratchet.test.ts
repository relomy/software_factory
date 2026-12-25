import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet, syntaxErrorRule, type Source } from "./ratchet.ts";
import { fakeSource, rule, v } from "./ratchet-fakes.ts";

test("a new violation in an ungrandfathered file fails", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs")])],
    allowance: {},
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [{ ...v("a.mjs"), kind: "violation" }]);
});

test("a grandfathered file passes however large it grows", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs"), v("a.mjs")])],
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("deleting an allowance entry while the violation remains fails", () => {
  const sources = [fakeSource([v("a.mjs")])];
  const before = runRatchet({
    mode: "check",
    sources,
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  const after = runRatchet({ mode: "check", sources, allowance: {} });
  assert.equal(before.ok, true);
  assert.equal(after.ok, false);
});

test("an entry for a different rule does not exempt the violation", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs")])],
    allowance: { "a.mjs": { "eslint(complexity)": 1 } },
  });
  assert.equal(result.ok, false);
});

test("a fixed file with a leftover allowance entry passes", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([])],
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.equal(result.ok, true);
});

test("a file list evaluates only the listed files", () => {
  const sources = [fakeSource([v("a.mjs"), v("b.mjs")])];
  const scoped = runRatchet({
    mode: "check",
    files: ["a.mjs"],
    sources,
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  const whole = runRatchet({
    mode: "check",
    sources,
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.equal(scoped.ok, true);
  assert.deepEqual(whole.failures, [{ ...v("b.mjs"), kind: "violation" }]);
});

test("the file list also filters a source that ignores it", () => {
  const everything: Source = () => [v("a.mjs"), v("b.mjs")];
  const result = runRatchet({
    mode: "check",
    files: ["a.mjs"],
    sources: [everything],
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.equal(result.ok, true);
});

test("init counts violations per file and rule, with sorted keys", () => {
  const result = runRatchet({
    mode: "init",
    sources: [
      fakeSource([
        v("b.mjs"),
        v("a.mjs", "eslint(complexity)"),
        v("a.mjs"),
        v("a.mjs"),
      ]),
    ],
    allowance: {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.nextAllowance, {
    "a.mjs": { "eslint(complexity)": 1, [rule]: 2 },
    "b.mjs": { [rule]: 1 },
  });
  assert.deepEqual(Object.keys(result.nextAllowance ?? {}), ["a.mjs", "b.mjs"]);
});

test("the allowance init produces passes a check of the same sources", () => {
  const sources = [fakeSource([v("a.mjs"), v("b.mjs")])];
  const { nextAllowance } = runRatchet({
    mode: "init",
    sources,
    allowance: {},
  });
  const result = runRatchet({
    mode: "check",
    sources,
    allowance: nextAllowance ?? {},
  });
  assert.equal(result.ok, true);
});

test("violations from several sources are combined", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs")]), fakeSource([v("b.mjs", "other")])],
    allowance: {},
  });
  assert.deepEqual(
    result.failures.map(({ file }) => file),
    ["a.mjs", "b.mjs"],
  );
});

test("a rule with no allowance entries fails like an ordinary lint error", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs", "eslint(no-shadow)")])],
    allowance: { "b.mjs": { [rule]: 1 } },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [
    { ...v("a.mjs", "eslint(no-shadow)"), kind: "violation" },
  ]);
});

test("a rule graduates when its entries are removed: its violations then fail", () => {
  const sources = [fakeSource([v("a.mjs")])];
  assert.equal(
    runRatchet({
      mode: "check",
      sources,
      allowance: { "a.mjs": { [rule]: 1 } },
    }).ok,
    true,
  );
  assert.equal(runRatchet({ mode: "check", sources, allowance: {} }).ok, false);
});

test("failures keep each diagnostic's position and message, ordered by place", () => {
  const late = { ...v("a.mjs"), line: 9, column: 2, message: "late" };
  const early = {
    ...v("a.mjs", "other"),
    line: 3,
    column: 5,
    message: "early",
  };
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([late, early])],
    allowance: {},
  });
  assert.deepEqual(result.failures, [
    { ...early, kind: "violation" },
    { ...late, kind: "violation" },
  ]);
});

test("a syntax error fails even when the allowance lists it", () => {
  const syntax = { ...v("a.mjs"), rule: syntaxErrorRule };
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([syntax, v("b.mjs")])],
    allowance: { "a.mjs": { [syntaxErrorRule]: 1 } },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.failures.map(({ file }) => file),
    ["a.mjs", "b.mjs"],
  );
});

test("init, shrink and transfer refuse while a syntax error hides a file's violations", () => {
  const syntax = { ...v("a.mjs"), rule: syntaxErrorRule };
  const sources = [fakeSource([syntax, { ...syntax, file: "c.mjs" }])];
  const allowance = { "a.mjs": { [rule]: 2 }, "b.mjs": { [rule]: 1 } };
  for (const mode of ["init", "shrink"] as const) {
    const result = runRatchet({ mode, sources, allowance });
    assert.equal(result.ok, false, mode);
    assert.equal(result.nextAllowance, undefined, mode);
    assert.match(result.reason ?? "", /syntax error.*a\.mjs, c\.mjs/, mode);
  }
  const scoped = runRatchet({
    mode: "shrink",
    files: ["a.mjs"],
    sources,
    allowance,
  });
  assert.equal(scoped.ok, false);
  const transfer = runRatchet({
    mode: "transfer",
    sources,
    allowance,
    transfer: { from: "b.mjs", to: "d.mjs" },
  });
  assert.equal(transfer.ok, false);
  assert.match(transfer.reason ?? "", /syntax error/);
});
