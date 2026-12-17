// Two ways an Allowance entry may enter without a base entry: a rule first added
// to .oxlintrc.json by the checked diff (its seed), and a typed-rule entry on a
// `.ts` that Git detects as renamed from JavaScript (a conversion). Both are
// bounded by the live count; every other new entry still fails the growth guard.
import assert from "node:assert/strict";
import test from "node:test";
import { runRatchet, type Allowance, type Source } from "./ratchet.ts";
import { fakeSource, v } from "./ratchet-fakes.ts";
import { introducedRules, seedableRules } from "./ratchet-new-entries.ts";

const call = "typescript(no-unsafe-call)";
const member = "typescript(no-unsafe-member-access)";
const sloppy = "eslint(eqeqeq)";

function check(options: {
  found: [string, string][];
  allowance: Allowance;
  baseAllowance?: Allowance;
  introduced?: string[];
  renames?: { from: string; to: string }[];
  sources?: Source[];
  files?: string[];
}) {
  return runRatchet({
    mode: "check",
    files: options.files,
    sources: options.sources ?? [
      fakeSource(options.found.map(([file, rule]) => v(file, rule))),
    ],
    allowance: options.allowance,
    baseAllowance: options.baseAllowance ?? {},
    introduced: new Set(options.introduced ?? []),
    renames: options.renames ?? [],
  });
}

const twice = (file: string, rule: string): [string, string][] => [
  [file, rule],
  [file, rule],
];

test("the diff that adds a rule may seed its entries up to the live count", () => {
  const result = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 2 } },
    introduced: [call],
  });
  assert.deepEqual(result, { ok: true, failures: [] });
});

test("a seed above the live count fails", () => {
  const result = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 3 } },
    introduced: [call],
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]?.message ?? "", /allowance grew from 0 to 3/);
});

test("the seed exempts only the rule the diff added", () => {
  const result = check({
    found: [["a.ts", sloppy]],
    allowance: { "a.ts": { [sloppy]: 1 } },
    introduced: [call],
  });
  assert.equal(result.ok, false);
});

test("a later pull request that grows the same rule fails", () => {
  const base = { "a.ts": { [call]: 2 } };
  const grown = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 3 } },
    baseAllowance: base,
  });
  assert.equal(grown.ok, false);
  assert.match(grown.failures[0]?.message ?? "", /allowance grew from 2 to 3/);
  const added = check({
    found: [...twice("a.ts", call), ["b.ts", call]],
    allowance: { "a.ts": { [call]: 2 }, "b.ts": { [call]: 1 } },
    baseAllowance: base,
  });
  assert.equal(added.ok, false);
});

test("a rule the base allowance already counts cannot seed, however it is introduced", () => {
  // Reaching the guard as introduced (a spelling the canonical form missed, a
  // category rule listed explicitly, a rule switched off and on again before its
  // entries were shrunk away): the base entry bounds it.
  const base = { "a.ts": { [call]: 2 } };
  const grown = check({
    found: [...twice("a.ts", call), ["a.ts", call], ["b.ts", call]],
    allowance: { "a.ts": { [call]: 3 }, "b.ts": { [call]: 1 } },
    baseAllowance: base,
    introduced: [call],
  });
  assert.equal(grown.ok, false);
  assert.deepEqual(
    grown.failures.map(({ file }) => file),
    ["a.ts", "b.ts"],
  );
  assert.deepEqual([...seedableRules(new Set([call, member]), base)], [member]);
});

test("a rule listed explicitly after a category counted it cannot seed", () => {
  const category = '{ "categories": { "correctness": "error" } }';
  const explicit = `{ "categories": { "correctness": "error" }, "rules": { "typescript/no-unsafe-call": "error" } }`;
  // The config comparison sees the explicit listing as new...
  assert.deepEqual([...introducedRules(category, explicit)], [call]);
  // ...but the category already counted the rule, so the base allowance holds it.
  const result = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 2 } },
    baseAllowance: { "a.ts": { [call]: 1 } },
    introduced: [...introducedRules(category, explicit)],
  });
  assert.equal(result.ok, false);
});

test("a rule switched off and on again seeds only if its entries were shrunk away", () => {
  const off = '{ "rules": { "typescript/no-unsafe-call": "off" } }';
  const on = '{ "rules": { "typescript/no-unsafe-call": "error" } }';
  const introduced = [...introducedRules(off, on)];
  assert.deepEqual(introduced, [call]);
  // The off diff left its entries in the allowance: they bound the re-enable.
  const kept = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 2 } },
    baseAllowance: { "a.ts": { [call]: 1 } },
    introduced,
  });
  assert.equal(kept.ok, false);
  // `--shrink` dropped them (no live violation while off): this is a graduation,
  // which `.oxlintrc.json` shows as a review-visible flip from off to on.
  const shrunk = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 2 } },
    baseAllowance: {},
    introduced,
  });
  assert.equal(shrunk.ok, true);
});

test("a conversion entry needs a TypeScript destination", () => {
  const result = check({
    found: [],
    sources: [],
    allowance: { "b.mjs": { [call]: 1 } },
    renames: [{ from: "a.mjs", to: "b.mjs" }],
  });
  assert.equal(result.ok, false);
});

test("without a measured count the seed cannot be bounded and passes", () => {
  // `--staged` has no sources; a full or committed run bounds the seed later.
  const result = check({
    found: [],
    sources: [],
    allowance: { "a.ts": { [call]: 9 } },
    introduced: [call],
  });
  assert.equal(result.ok, true);
});

test("a scoped run bounds only the files it measured", () => {
  const result = check({
    found: [["a.ts", call]],
    files: ["a.ts"],
    allowance: { "a.ts": { [call]: 2 }, "b.ts": { [call]: 5 } },
    introduced: [call],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.failures.map(({ file }) => file),
    ["a.ts"],
  );
});

const converted = { from: "a.mjs", to: "a.ts" };
const javascriptBase = { "a.mjs": { "typescript-only": 1 } };

test("a conversion renamed from JavaScript passes up to the live count", () => {
  for (const from of ["a.mjs", "a.js", "a.cjs", "a.jsx"]) {
    const result = check({
      found: [...twice("a.ts", call), ["a.ts", member]],
      allowance: { "a.ts": { [call]: 2, [member]: 1 } },
      baseAllowance: { [from]: { "typescript-only": 1 } },
      renames: [{ from, to: "a.ts" }],
    });
    assert.deepEqual(result, { ok: true, failures: [] }, from);
  }
});

test("a rename that exceeds the live count fails", () => {
  const result = check({
    found: twice("a.ts", call),
    allowance: { "a.ts": { [call]: 3 } },
    baseAllowance: javascriptBase,
    renames: [converted],
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]?.message ?? "", /allowance grew from 0 to 3/);
});

test("a new .ts that was not renamed fails whatever its entry", () => {
  const found = twice("a.ts", call);
  const noEntry = check({
    found,
    allowance: {},
    baseAllowance: javascriptBase,
  });
  assert.equal(noEntry.ok, false);
  assert.equal(noEntry.failures[0]?.kind, "violation");
  const withEntry = check({
    found,
    allowance: { "a.ts": { [call]: 2 } },
    baseAllowance: javascriptBase,
  });
  assert.equal(withEntry.ok, false);
  assert.match(withEntry.failures[0]?.message ?? "", /allowance grew/);
});

test("only a JavaScript source and a typed rule convert", () => {
  const typescriptSource = check({
    found: twice("b.ts", call),
    allowance: { "b.ts": { [call]: 2 } },
    baseAllowance: { "a.ts": { [call]: 1 } },
    renames: [{ from: "a.ts", to: "b.ts" }],
  });
  assert.equal(typescriptSource.ok, false);
  const otherRule = check({
    found: twice("a.ts", sloppy),
    allowance: { "a.ts": { [sloppy]: 2 } },
    baseAllowance: javascriptBase,
    renames: [converted],
  });
  assert.equal(otherRule.ok, false);
});
