// Reading `.oxlintrc.json`: which rules a config enables, in the diagnostic-code
// form the Allowance uses, and which of them the head adds to the base.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalRule,
  configuredRules,
  introducedRules,
  typedRules,
} from "./ratchet-new-entries.ts";

const call = "typescript(no-unsafe-call)";
const sloppy = "eslint(eqeqeq)";

test("a respelled rule id is the same rule and is not introduced", () => {
  const spelled = (id: string) =>
    `{ "rules": { "${id}": "error", "@typescript-eslint/no-explicit-any": "warn" } }`;
  assert.equal(
    canonicalRule("@typescript-eslint/no-unsafe-call"),
    "typescript(no-unsafe-call)",
  );
  assert.equal(canonicalRule("typescript/no-unsafe-call"), call);
  assert.equal(canonicalRule("eqeqeq"), sloppy);
  assert.equal(canonicalRule("eslint/eqeqeq"), sloppy);
  assert.deepEqual(
    [
      ...introducedRules(
        spelled("@typescript-eslint/no-unsafe-call"),
        spelled("typescript/no-unsafe-call"),
      ),
    ],
    [],
  );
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
    ].sort(),
  );
});

test("a rule is introduced when the head enables it and the base does not", () => {
  const head = config.replace(
    '"eslint/no-debugger": "off"',
    '"eslint/no-debugger": "error"',
  );
  assert.deepEqual([...introducedRules(config, head)], ["eslint(no-debugger)"]);
  assert.deepEqual([...introducedRules(config, config)], []);
  assert.deepEqual([...introducedRules(head, config)], []);
  assert.equal(introducedRules(undefined, config).size, 5);
});

test("a config that is not JSON fails closed", () => {
  assert.throws(
    () => introducedRules(config, "{ not json"),
    /\.oxlintrc\.json/,
  );
});

test("the typed rules are the ones .oxlintrc.json enables for TypeScript", () => {
  const raw = readFileSync(
    join(import.meta.dirname, "..", ".oxlintrc.json"),
    "utf8",
  );
  const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as {
    overrides: { files: string[]; rules: Record<string, string> }[];
  };
  const override = parsed.overrides.find((entry) =>
    entry.files.includes("**/*.ts"),
  );
  const enabled = new Set<string>(
    Object.keys(override?.rules ?? {}).map((id) => {
      const [plugin, name] = id.split("/");
      return `${plugin}(${name})`;
    }),
  );
  assert.deepEqual([...typedRules].sort(), [...enabled].sort());
});
