// The merge-base count check through the pure core, with an injected pair of
// content readers. Two count-valued fixture rules prove the check is not
// specific to one measure: lines and words.
import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet, type CountRule, type RatchetInput } from "./ratchet.ts";
import { fakeSource, v } from "./ratchet-fakes.ts";

const rule = "test/count";
const wordsRule = "fixture(max-words)";
const words: CountRule = {
  unit: "words",
  limit: 2,
  measure: (content) => content.split(/\s+/).filter(Boolean).length,
};
const rules = {
  [rule]: {
    unit: "lines",
    limit: 300,
    measure: (content: string) => content.split("\n").filter(Boolean).length,
  } satisfies CountRule,
  [wordsRule]: words,
};

const lines = (n: number) => "x\n".repeat(n);
const text = (n: number) => "w ".repeat(n);

function check(
  allowance: RatchetInput["allowance"],
  head: Record<string, string>,
  base: Record<string, string>,
  extra: Partial<RatchetInput> = {},
) {
  return runRatchet({
    mode: "check",
    sources: [],
    allowance,
    baseAllowance: allowance,
    counts: { rules, head: (f) => head[f], base: (f) => base[f] },
    ...extra,
  });
}

test("a listed file at, under and over its merge-base count", () => {
  const allowance = { "a.mjs": { [rule]: 1 } };
  const base = { "a.mjs": lines(400) };
  assert.equal(check(allowance, { "a.mjs": lines(400) }, base).ok, true);
  assert.equal(check(allowance, { "a.mjs": lines(350) }, base).ok, true);
  const over = check(allowance, { "a.mjs": lines(401) }, base);
  assert.equal(over.ok, false);
  assert.deepEqual(over.failures, [
    {
      file: "a.mjs",
      rule,
      kind: "count",
      line: 1,
      column: 1,
      message: "grew from 400 to 401 lines",
    },
  ]);
});

test("any count-valued rule is compared, not only line counts", () => {
  const allowance = { "a.mjs": { [wordsRule]: 1 } };
  const base = { "a.mjs": text(5) };
  assert.equal(check(allowance, { "a.mjs": text(5) }, base).ok, true);
  assert.equal(check(allowance, { "a.mjs": text(4) }, base).ok, true);
  const over = check(allowance, { "a.mjs": text(6) }, base);
  assert.deepEqual(
    over.failures.map(({ rule: id, message }) => [id, message]),
    [[wordsRule, "grew from 5 to 6 words"]],
  );
});

test("each rule of a file is compared with its own measure", () => {
  const allowance = { "a.mjs": { [rule]: 1, [wordsRule]: 1 } };
  const result = check(
    allowance,
    { "a.mjs": "a b c\n".repeat(301) },
    { "a.mjs": "a b\n".repeat(301) },
  );
  assert.deepEqual(
    result.failures.map(({ rule: id }) => id),
    [wordsRule],
  );
});

test("a renamed file is compared with its pre-move content", () => {
  const allowance = { "new.mjs": { [rule]: 1 } };
  const baseAllowance = { "old.mjs": { [rule]: 1 } };
  const renames = [{ from: "old.mjs", to: "new.mjs" }];
  const base = { "old.mjs": lines(400) };
  const run = (n: number) =>
    check(allowance, { "new.mjs": lines(n) }, base, { baseAllowance, renames });
  assert.equal(run(400).ok, true);
  assert.equal(run(399).ok, true);
  assert.equal(run(401).ok, false);
});

test("a file compared without a rename reads only its own path", () => {
  const allowance = { "new.mjs": { [rule]: 1 } };
  const result = check(
    allowance,
    { "new.mjs": lines(500) },
    { "old.mjs": lines(500) },
    { baseAllowance: { "old.mjs": { [rule]: 1 } } },
  );
  // No base content at the new path: the Allowance growth guard decides.
  assert.deepEqual(
    result.failures.map(({ kind, file }) => [kind, file]),
    [["growth", "new.mjs"]],
  );
});

test("a new file has no free pass: the Allowance growth guard rejects its entry", () => {
  const result = check(
    { "new.mjs": { [rule]: 1 } },
    { "new.mjs": lines(400) },
    {},
    { baseAllowance: {} },
  );
  assert.deepEqual(
    result.failures.map(({ kind }) => kind),
    ["growth"],
  );
});

test("a stale base entry gives a new file over the limit no free pass", () => {
  const allowance = { "gone.mjs": { [rule]: 1 } };
  const run = (head: string) =>
    check(allowance, { "gone.mjs": head }, {}, { baseAllowance: allowance });
  const result = run(lines(500));
  assert.deepEqual(result.failures, [
    {
      file: "gone.mjs",
      rule,
      kind: "count",
      line: 1,
      column: 1,
      message: "500 lines and no content at the merge-base",
    },
  ]);
  assert.equal(run(lines(300)).ok, true);
});

test("a new file without an entry is an ordinary violation", () => {
  const result = check(
    {},
    { "new.mjs": lines(400) },
    {},
    { sources: [fakeSource([v("new.mjs")])] },
  );
  assert.deepEqual(
    result.failures.map(({ kind }) => kind),
    ["violation"],
  );
});

test("a deleted file and a graduated file leave through obsolete entries", () => {
  const allowance = {
    "gone.mjs": { [rule]: 1 },
    "small.mjs": { [rule]: 1 },
  };
  const base = { "gone.mjs": lines(400), "small.mjs": lines(400) };
  assert.equal(check(allowance, { "small.mjs": lines(300) }, base).ok, true);
  const shrunk = runRatchet({
    mode: "shrink",
    sources: [fakeSource([])],
    allowance,
  });
  assert.deepEqual(shrunk.nextAllowance, {});
});

test("a leftover entry on a file that never violated does not make growth fail", () => {
  const allowance = { "a.mjs": { [rule]: 1 } };
  const result = check(
    allowance,
    { "a.mjs": lines(290) },
    { "a.mjs": lines(250) },
  );
  assert.equal(result.ok, true);
});

test("a file whose base count is exactly the limit fails once it grows past it", () => {
  const allowance = { "a.mjs": { [rule]: 1 } };
  assert.equal(
    check(allowance, { "a.mjs": lines(301) }, { "a.mjs": lines(300) }).ok,
    false,
  );
});

test("an allowance-only edit adds no count failure", () => {
  const base = { "a.mjs": lines(400) };
  const result = check({ "a.mjs": { [rule]: 1 } }, base, base);
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("only files that differ from the base are compared", () => {
  const allowance = {
    "a.mjs": { [rule]: 1 },
    "b.mjs": { [rule]: 1 },
  };
  const head: Record<string, string> = {
    "a.mjs": lines(401),
    "b.mjs": lines(401),
  };
  const base: Record<string, string> = {
    "a.mjs": lines(400),
    "b.mjs": lines(400),
  };
  const run = (changed: string[]) =>
    check(allowance, head, base, {
      counts: {
        rules,
        head: (f) => head[f],
        base: (f) => base[f],
        changed: new Set(changed),
      },
    });
  assert.deepEqual(run([]), { ok: true, failures: [] });
  assert.deepEqual(
    run(["b.mjs"]).failures.map(({ file }) => file),
    ["b.mjs"],
  );
});

test("a file list evaluates the count of the listed files only", () => {
  const allowance = {
    "a.mjs": { [rule]: 1 },
    "b.mjs": { [rule]: 1 },
  };
  const head = { "a.mjs": lines(401), "b.mjs": lines(401) };
  const base = { "a.mjs": lines(400), "b.mjs": lines(400) };
  const scoped = check(allowance, head, base, { files: ["a.mjs"] });
  assert.deepEqual(
    scoped.failures.map(({ file }) => file),
    ["a.mjs"],
  );
});

test("rules without a count definition keep their current semantics", () => {
  const result = check(
    { "a.mjs": { "eslint(complexity)": 1 } },
    { "a.mjs": lines(9999) },
    { "a.mjs": lines(1) },
    { sources: [fakeSource([v("a.mjs", "eslint(complexity)")])] },
  );
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("init seeds a count-valued entry as 1 and report keeps diagnostic counts", () => {
  const found = [v("a.mjs"), v("a.mjs"), v("b.mjs", "eslint(complexity)")];
  const counts = { rules, head: () => lines(999), base: () => lines(1) };
  const init = runRatchet({
    mode: "init",
    sources: [fakeSource(found)],
    allowance: {},
    counts,
  });
  assert.deepEqual(init.nextAllowance, {
    "a.mjs": { [rule]: 1 },
    "b.mjs": { "eslint(complexity)": 1 },
  });
  const report = runRatchet({
    mode: "report",
    sources: [fakeSource(found)],
    allowance: {},
    counts,
  });
  assert.deepEqual(report.report, {
    rules: {
      "eslint(complexity)": { files: 1, violations: 1 },
      [rule]: { files: 1, violations: 2 },
    },
  });
});
