import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet, type Source, type Violation } from "./ratchet.ts";

const rule = "eslint(max-lines)";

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
    sources: [fakeSource([{ file: "a.mjs", rule }])],
    allowance: {},
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [
    { file: "a.mjs", rule, reason: "new-violation" },
  ]);
});

test("a grandfathered file passes however large it grows", () => {
  const result = runRatchet({
    mode: "check",
    sources: [
      fakeSource([
        { file: "a.mjs", rule },
        { file: "a.mjs", rule },
      ]),
    ],
    allowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("deleting an allowance entry while the violation remains fails", () => {
  const sources = [fakeSource([{ file: "a.mjs", rule }])];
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
    sources: [fakeSource([{ file: "a.mjs", rule }])],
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
  const sources = [
    fakeSource([
      { file: "a.mjs", rule },
      { file: "b.mjs", rule },
    ]),
  ];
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
  assert.deepEqual(whole.failures, [
    { file: "b.mjs", rule, reason: "new-violation" },
  ]);
});

test("the file list also filters a source that ignores it", () => {
  const everything: Source = () => [
    { file: "a.mjs", rule },
    { file: "b.mjs", rule },
  ];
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
        { file: "b.mjs", rule },
        { file: "a.mjs", rule: "eslint(complexity)" },
        { file: "a.mjs", rule },
        { file: "a.mjs", rule },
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
  const sources = [
    fakeSource([
      { file: "a.mjs", rule },
      { file: "b.mjs", rule },
    ]),
  ];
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
    sources: [
      fakeSource([{ file: "a.mjs", rule }]),
      fakeSource([{ file: "b.mjs", rule: "other" }]),
    ],
    allowance: {},
  });
  assert.deepEqual(
    result.failures.map(({ file }) => file),
    ["a.mjs", "b.mjs"]
  );
});
