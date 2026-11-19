import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet, type Source, type Violation } from "./ratchet.ts";

const rule = "eslint(max-lines)";

// Position and message are irrelevant to the rules under test.
function v(file: string, ruleId = rule): Violation {
  return { file, rule: ruleId, line: 1, column: 1, message: "m" };
}

// A fake source that honours the file scope like a real one.
function fakeSource(found: Violation[]): Source {
  return (files) =>
    files === undefined
      ? found
      : found.filter(({ file }) => files.includes(file));
}

test("a new violation in an ungrandfathered file fails", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs")])],
    allowance: {},
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [v("a.mjs")]);
});

test("a grandfathered file passes however large it grows", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs"), v("a.mjs")])],
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("allowance growth fails against the base value", () => {
  const result = runRatchet({
    mode: "check",
    sources: [],
    allowance: { "a.mjs": { [rule]: 2 } },
    baseAllowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]?.message ?? "", /allowance grew from 1 to 2/);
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
  assert.deepEqual(whole.failures, [v("b.mjs")]);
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
    ["a.mjs", "b.mjs"]
  );
});

test("a rule with no allowance entries fails like an ordinary lint error", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([v("a.mjs", "eslint(no-shadow)")])],
    allowance: { "b.mjs": { [rule]: 1 } },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [v("a.mjs", "eslint(no-shadow)")]);
});

test("a rule graduates when its entries are removed: its violations then fail", () => {
  const sources = [fakeSource([v("a.mjs")])];
  assert.equal(
    runRatchet({
      mode: "check",
      sources,
      allowance: { "a.mjs": { [rule]: 1 } },
    }).ok,
    true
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
  assert.deepEqual(result.failures, [early, late]);
});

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

test("rename guard accepts only a paired move with a removed source entry", () => {
  const valid = {
    mode: "check" as const,
    sources: [fakeSource([v("new.mjs")])],
    allowance: { "new.mjs": { [rule]: 1 } },
    baseAllowance: { "old.mjs": { [rule]: 2 } },
    renames: [{ from: "old.mjs", to: "new.mjs" }],
  };
  assert.equal(runRatchet(valid).ok, true);
  assert.equal(
    runRatchet({
      ...valid,
      allowance: { ...valid.allowance, "old.mjs": { [rule]: 1 } },
    }).ok,
    false
  );
  assert.equal(
    runRatchet({ ...valid, baseAllowance: { "old.mjs": { [rule]: 0 } } }).ok,
    false
  );
  assert.equal(
    runRatchet({ ...valid, renames: [{ from: "elsewhere", to: "new.mjs" }] })
      .ok,
    false
  );
});

test("rename guard matches each rule and rejects unrelated or insufficient sources", () => {
  const input = {
    mode: "check" as const,
    sources: [fakeSource([])],
    allowance: { "new.mjs": { [rule]: 1, other: 1 } },
    baseAllowance: { "old.mjs": { [rule]: 2, other: 0 } },
    renames: [{ from: "old.mjs", to: "new.mjs" }],
  };
  const result = runRatchet(input);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.failures.map(({ rule: failedRule }) => failedRule),
    ["other"]
  );
  assert.equal(
    runRatchet({
      ...input,
      baseAllowance: { "old.mjs": { [rule]: 0, other: 0 } },
    }).ok,
    false
  );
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
});
