// The type assertion and non-null assertion count rules, through the real
// measures and the pure ratchet core, and the disable comments that must not
// hide either one.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  castRule,
  countRules,
  measuredConfig,
  nonNullRule,
} from "./ratchet-count-rules.ts";
import { hiddenCastSource } from "./ratchet-hidden-casts.ts";
import { runRatchet, type Source } from "./ratchet.ts";
import { ok as passed, fixture } from "./test-support/ratchet-rule-fixture.ts";

const root = join(import.meta.dirname, "..");
const rules = [castRule, nonNullRule];
const cast = (name: string) =>
  `export const ${name} = (v: unknown) => v as string;\n`;
const nonNull = (name: string) =>
  `export const ${name} = (v?: string) => v!;\n`;
const clean = "export const clean = (v: string) => v;\n";
const forms = [
  { rule: castRule, bad: cast },
  { rule: nonNullRule, bad: nonNull },
];

type Tree = Record<string, string>;

function check(
  head: Tree,
  base: Tree,
  listed: Record<string, string[]>,
  renames?: { from: string; to: string }[],
) {
  const source: Source = () =>
    Object.entries(head).flatMap(([file, content]) =>
      rules
        .filter((rule) => (countRules[rule]?.measure(content) ?? 0) > 0)
        .map((rule) => ({ file, rule, message: "over", line: 1, column: 1 })),
    );
  const allowance = Object.fromEntries(
    Object.entries(listed).map(([file, names]) => [
      file,
      Object.fromEntries(names.map((name) => [name, 1])),
    ]),
  );
  return runRatchet({
    mode: "check",
    sources: [source],
    allowance,
    baseAllowance: allowance,
    renames,
    counts: {
      rules: countRules,
      head: (file) => head[file],
      base: (file) => base[file],
    },
  });
}

for (const { rule, bad } of forms) {
  const listed = { "a.ts": [rule] };
  const two = { "a.ts": bad("f") + bad("g") };

  test(`${rule}: a new one in a listed file fails, removing one passes`, () => {
    const worse = { "a.ts": two["a.ts"] + bad("h") };
    assert.equal(check(two, two, listed).ok, true);
    assert.equal(check(worse, two, listed).failures[0]?.kind, "count");
    assert.equal(check({ "a.ts": bad("f") }, two, listed).ok, true);
  });

  test(`${rule}: a new file with one fails`, () => {
    assert.equal(check({ "new.ts": bad("f") }, {}, {}).ok, false);
  });

  test(`${rule}: a split that moves one into a new file fails`, () => {
    const head = { "a.ts": bad("f"), "b.ts": bad("g") };
    const result = check(head, two, listed);
    assert.deepEqual(
      result.failures.map(({ file }) => file),
      ["b.ts"],
    );
  });

  test(`${rule}: a .mjs to .ts rename that adds one fails`, () => {
    const renames = [{ from: "a.mjs", to: "a.ts" }];
    const base = { "a.mjs": clean };
    assert.equal(check({ "a.ts": bad("f") }, base, {}, renames).ok, false);
    assert.equal(check({ "a.ts": bad("f") }, base, listed, renames).ok, false);
    assert.equal(check({ "a.ts": clean }, base, {}, renames).ok, true);
  });
}

test("as const and satisfies are not counted", () => {
  const content =
    'export const a = ["x"] as const;\nexport const b = {} satisfies object;\n';
  for (const rule of rules) {
    assert.equal(countRules[rule]?.measure(content), 0, rule);
  }
});

test("each rule is counted separately, angle-bracket and nested casts included", () => {
  const content =
    cast("f") +
    "export const g = (v: unknown) => <string>(<unknown>v);\n" +
    nonNull("h");
  assert.equal(countRules[castRule]?.measure(content), 3);
  assert.equal(countRules[nonNullRule]?.measure(content), 1);
});

const disables = (rule: string) => {
  const id = rule.replace(/^typescript\((.*)\)$/, "typescript/$1");
  return [
    (code: string) => `// oxlint-disable-next-line ${id} -- why\n${code}`,
    (code: string) => `// eslint-disable-next-line\n${code}`,
    (code: string) => `${code.trimEnd()} // oxlint-disable-line\n`,
    (code: string) => `/* oxlint-disable */\n${code}`,
  ];
};

for (const { rule, bad } of forms) {
  test(`${rule}: a disable comment does not lower the count`, () => {
    for (const disable of disables(rule)) {
      const content = disable(bad("f"));
      assert.equal(countRules[rule]?.measure(content), 1, content);
    }
  });

  test(`${rule}: a disabled one is still reported`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-hidden-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, ".oxlintrc.json"), "{}\n");
    const files = disables(rule).map((disable, index) => {
      writeFileSync(join(dir, `f${index}.ts`), disable(bad("f")));
      return `f${index}.ts`;
    });
    writeFileSync(join(dir, "plain.ts"), bad("f"));
    const found = hiddenCastSource({ root: dir, list: () => [] })([
      ...files,
      "plain.ts",
    ]);
    // The unhidden one is the main oxlint run's to report.
    assert.deepEqual(
      found.map(({ file, rule: name }) => `${file} ${name}`).sort(),
      files.map((file) => `${file} ${rule}`),
    );
  });
}

test("the command line rejects a cast behind a disable comment", (t) => {
  const { write, run } = fixture(t);
  write("sneaky.ts", `/* oxlint-disable */\n${cast("f")}`);
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /sneaky\.ts:2:\d+: typescript\(consistent-type-assertions\)/,
  );
  write("sneaky.ts", clean);
  passed(run());
});

test(".oxlintrc.json enables both rules for every file, as the measure lints them", () => {
  const config: unknown = JSON.parse(
    readFileSync(join(root, ".oxlintrc.json"), "utf8").replace(
      /^\s*\/\/.*$/gm,
      "",
    ),
  );
  const isConfig = (
    value: unknown,
  ): value is {
    rules: Record<string, unknown>;
    overrides: { rules: object }[];
  } => typeof value === "object" && value !== null && "rules" in value;
  assert.ok(isConfig(config));
  const measured = new Map(Object.entries(measuredConfig.rules));
  for (const name of [
    "typescript/consistent-type-assertions",
    "typescript/no-non-null-assertion",
  ]) {
    assert.deepEqual(config.rules[name], measured.get(name), name);
    assert.ok(config.overrides.every(({ rules: r }) => !(name in r)));
  }
  for (const rule of rules) assert.equal(countRules[rule]?.limit, 0);
});
