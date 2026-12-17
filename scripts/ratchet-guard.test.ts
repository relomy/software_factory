import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet } from "./ratchet.ts";
import { fakeSource, rule, v } from "./ratchet-fakes.ts";

test("allowance growth fails against the base value", () => {
  const result = runRatchet({
    mode: "check",
    sources: [],
    allowance: { "a.mjs": { [rule]: 2 } },
    baseAllowance: { "a.mjs": { [rule]: 1 } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.kind, "growth");
  assert.match(result.failures[0]?.message ?? "", /allowance grew from 1 to 2/);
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
    false,
  );
  assert.equal(
    runRatchet({ ...valid, baseAllowance: { "old.mjs": { [rule]: 0 } } }).ok,
    false,
  );
  assert.equal(
    runRatchet({ ...valid, renames: [{ from: "elsewhere", to: "new.mjs" }] })
      .ok,
    false,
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
    ["other"],
  );
  assert.equal(
    runRatchet({
      ...input,
      baseAllowance: { "old.mjs": { [rule]: 0, other: 0 } },
    }).ok,
    false,
  );
});

test("without renames a key absent from the base fails as growth", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([])],
    allowance: { "new.mjs": { [rule]: 1 } },
    baseAllowance: { "old.mjs": { [rule]: 1 } },
    renames: undefined,
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]?.message ?? "", /allowance grew from 0 to 1/);
});

test("a rename fails when the source keeps another rule's entry", () => {
  const result = runRatchet({
    mode: "check",
    sources: [fakeSource([])],
    allowance: {
      "new.mjs": { [rule]: 1 },
      "old.mjs": { other: 1 },
    },
    baseAllowance: { "old.mjs": { [rule]: 1, other: 1 } },
    renames: [{ from: "old.mjs", to: "new.mjs" }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]?.file, "new.mjs");
});
