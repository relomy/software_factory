// Two ways an Allowance entry may enter without a base entry: a rule first added
// to .oxlintrc.json by the checked diff (its seed), and a typed-rule entry on a
// `.ts` that Git detects as renamed from JavaScript (a conversion). Both are
// bounded by the live count; every other new entry still fails the growth guard.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runRatchet, type Allowance, type Source } from "./ratchet.ts";
import { fakeSource, v } from "./ratchet-fakes.ts";
import {
  configuredRules,
  introducedRules,
  typedRules,
} from "./ratchet-new-entries.ts";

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
    ["a.ts"]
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

const config = `{
  // Whole-line comments are allowed.
  "rules": {
    "eslint/eqeqeq": ["error", "always"],
    "typescript/no-explicit-any": "warn",
    "eslint/no-debugger": "off",
    "import/no-cycle": 2,
    "no-eval": "error"
  },
  "overrides": [
    { "files": ["**/*.ts"], "rules": { "typescript/no-unsafe-call": "error" } }
  ]
}`;

test("configured rules are the enabled ones, in diagnostic-code form", () => {
  assert.deepEqual(
    [...configuredRules(config)].sort(),
    [
      "eslint(eqeqeq)",
      "eslint(no-eval)",
      "import(no-cycle)",
      "typescript(no-explicit-any)",
      "typescript(no-unsafe-call)",
    ].sort()
  );
});

test("a rule is introduced when the head enables it and the base does not", () => {
  const head = config.replace(
    '"eslint/no-debugger": "off"',
    '"eslint/no-debugger": "error"'
  );
  assert.deepEqual([...introducedRules(config, head)], ["eslint(no-debugger)"]);
  assert.deepEqual([...introducedRules(config, config)], []);
  assert.deepEqual([...introducedRules(head, config)], []);
  assert.equal(introducedRules(undefined, config).size, 5);
});

test("a config that is not JSON fails closed", () => {
  assert.throws(
    () => introducedRules(config, "{ not json"),
    /\.oxlintrc\.json/
  );
});

test("the typed rules are the ones .oxlintrc.json enables for TypeScript", () => {
  const raw = readFileSync(
    join(import.meta.dirname, "..", ".oxlintrc.json"),
    "utf8"
  );
  const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as {
    overrides: { files: string[]; rules: Record<string, string> }[];
  };
  const override = parsed.overrides.find((entry) =>
    entry.files.includes("**/*.ts")
  );
  const enabled = new Set<string>(
    Object.keys(override?.rules ?? {}).map((id) => {
      const [plugin, name] = id.split("/");
      return `${plugin}(${name})`;
    })
  );
  assert.deepEqual([...typedRules].sort(), [...enabled].sort());
});
