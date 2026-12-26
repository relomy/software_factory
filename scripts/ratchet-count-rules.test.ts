// The function length and complexity count rules, through the real measures and
// the pure ratchet core. A source stands in for oxlint by reporting the rule
// whenever the measure finds an excess; the measure is proved against oxlint
// itself on repository files further down.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertionConfig,
  complexityRule,
  countRules,
  functionLimits,
  linesRule,
  measuredConfig,
  oxlintRuns,
} from "./ratchet-count-rules.ts";
import { parseOxlintJson } from "./ratchet-oxlint.ts";
import { runRatchet, type Source } from "./ratchet.ts";

const root = join(import.meta.dirname, "..");
const bodyLines = (n: number) => "  void 0;\n".repeat(n);
const longFunction = (name: string, n: number) =>
  `export function ${name}(): void {\n${bodyLines(n)}}\n`;
const branchy = (name: string, branches: number) =>
  `export function ${name}(a: number): number {\n${Array.from(
    { length: branches },
    (_, i) => `  if (a === ${i}) return ${i};\n`,
  ).join("")}  return -1;\n}\n`;

const cases = [
  {
    rule: linesRule,
    // 201 lines of body plus the two braces is 203; 3 over.
    over: (name: string, extra: number) => longFunction(name, 198 + extra),
    ok: (name: string) => longFunction(name, 198),
  },
  {
    rule: complexityRule,
    // complexity is 1 plus one per branch; 40 is allowed.
    over: (name: string, extra: number) => branchy(name, 39 + extra),
    ok: (name: string) => branchy(name, 39),
  },
];

function check(
  rule: string,
  head: Record<string, string>,
  base: Record<string, string>,
  listed: string[],
  renames?: { from: string; to: string }[],
) {
  const source: Source = () =>
    Object.entries(head).flatMap(([file, content]) =>
      countRules[rule]!.measure(content) > 0
        ? [{ file, rule, message: "over", line: 1, column: 1 }]
        : [],
    );
  return runRatchet({
    mode: "check",
    sources: [source],
    allowance: Object.fromEntries(listed.map((f) => [f, { [rule]: 1 }])),
    baseAllowance: Object.fromEntries(listed.map((f) => [f, { [rule]: 1 }])),
    renames,
    counts: {
      rules: countRules,
      head: (f) => head[f],
      base: (f) => base[f],
    },
  });
}

for (const { rule, over, ok } of cases) {
  test(`${rule}: a listed function that gets worse fails, one that improves passes`, () => {
    const base = { "a.ts": over("f", 2) };
    assert.equal(check(rule, base, base, ["a.ts"]).ok, true);
    assert.equal(
      check(rule, { "a.ts": over("f", 1) }, base, ["a.ts"]).ok,
      true,
    );
    const worse = check(rule, { "a.ts": over("f", 3) }, base, ["a.ts"]);
    assert.equal(worse.ok, false);
    assert.equal(worse.failures[0]?.kind, "count");
  });

  test(`${rule}: a second function over the limit in a listed file fails`, () => {
    const base = { "a.ts": over("f", 1) };
    const head = { "a.ts": over("f", 1) + over("g", 1) };
    assert.equal(check(rule, head, base, ["a.ts"]).ok, false);
  });

  test(`${rule}: a function over the limit in an unlisted or new file fails`, () => {
    const head = { "a.ts": over("f", 1) };
    assert.equal(check(rule, head, head, []).ok, false);
    assert.equal(check(rule, head, {}, []).ok, false);
    assert.equal(check(rule, head, {}, ["a.ts"]).ok, false);
    assert.equal(check(rule, { "a.ts": ok("f") }, {}, []).ok, true);
  });

  test(`${rule}: a renamed file is compared with its old content`, () => {
    const renames = [{ from: "old.ts", to: "new.ts" }];
    const base = { "old.ts": over("f", 2) };
    assert.equal(
      check(rule, { "new.ts": over("f", 2) }, base, ["new.ts"], renames).ok,
      true,
    );
    assert.equal(
      check(rule, { "new.ts": over("f", 3) }, base, ["new.ts"], renames).ok,
      false,
    );
  });

  test(`${rule}: the measure is the summed excess over the limit`, () => {
    const measure = countRules[rule]!.measure;
    assert.equal(measure(ok("f")), 0);
    assert.equal(measure(over("f", 1)), 1);
    assert.equal(measure(over("f", 1) + over("g", 4)), 5);
  });
}

test("JSX content is measured like any other, and unparseable content fails loudly", () => {
  const measure = countRules[linesRule]!.measure;
  const jsx = `export function C() {\n${bodyLines(250)}  return <div />;\n}\n`;
  assert.equal(measure(jsx), 53);
  assert.throws(() => measure("export function ("));
});

test("a failure on the .tsx retry reports the .ts failure too", () => {
  assert.throws(
    () => countRules[linesRule]!.measure("export function (probe"),
    (error: Error) =>
      error.cause instanceof Error &&
      /as \.ts \(.*Expected/s.test(error.message),
  );
});

test("blank lines and comments do not count toward the function length", () => {
  const measure = countRules[linesRule]!.measure;
  const blanks = `export function f(): void {\n${"  void 0;\n\n".repeat(110)}}\n`;
  const comments = `export function f(): void {\n${"  // note\n  void 0;\n".repeat(110)}}\n`;
  assert.equal(measure(blanks), 0);
  assert.equal(measure(comments), 0);
});

function oxlintExcess(file: string): Record<string, number> {
  const result = spawnSync(
    join(root, "node_modules", ".bin", "oxlint"),
    ["--format", "json", file],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const excess: Record<string, number> = {};
  for (const { rule, message } of parseOxlintJson(result.stdout, root)) {
    if (!(rule in countRules)) continue;
    // An assertion diagnostic counts as one; a function's is its excess.
    if (!(rule in functionLimits)) {
      excess[rule] = (excess[rule] ?? 0) + 1;
      continue;
    }
    const found = /(?:complexity of|lines \() ?(\d+)/.exec(message);
    const limit = functionLimits[rule as keyof typeof functionLimits];
    excess[rule] = (excess[rule] ?? 0) + Number(found?.[1]) - limit;
  }
  return excess;
}

test("the measures agree with what oxlint reports for repository files", () => {
  for (const file of [
    "scripts/ratchet-cli.ts",
    "scripts/test-inventory-pairs.ts",
    "scripts/shell-words.ts",
    "scripts/ratchet-typescript.ts",
    "scripts/standards-rules.ts",
  ]) {
    const content = readFileSync(join(root, file), "utf8");
    const expected = oxlintExcess(file);
    for (const [rule, spec] of Object.entries(countRules)) {
      assert.equal(
        spec.measure(content),
        expected[rule] ?? 0,
        `${file} ${rule}`,
      );
    }
  }
});

test("test code is not checked", () => {
  const config = JSON.parse(
    readFileSync(join(root, ".oxlintrc.json"), "utf8").replace(
      /^\s*\/\/.*$/gm,
      "",
    ),
  ) as { overrides: { files: string[]; rules: Record<string, string> }[] };
  const override = config.overrides.find(
    ({ rules }) => rules["eslint/complexity"] === "off",
  );
  assert.deepEqual(override?.rules, {
    "eslint/max-lines-per-function": "off",
    "eslint/complexity": "off",
  });
  assert.ok(override?.files.includes("**/*.{test,spec}.*"));
});

test("oxlint with the repository config skips test code and checks the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-count-test-"));
  try {
    const long = longFunction("f", 250);
    const reported = (name: string) => {
      writeFileSync(join(dir, name), long);
      const result = spawnSync(
        join(root, "node_modules", ".bin", "oxlint"),
        [
          "-c",
          join(root, ".oxlintrc.json"),
          "--format",
          "json",
          join(dir, name),
        ],
        { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      return parseOxlintJson(result.stdout, dir)
        .map(({ rule }) => rule)
        .filter((rule) => rule in countRules);
    };
    assert.deepEqual(reported("big.ts"), [linesRule]);
    assert.deepEqual(reported("big.test.ts"), []);
    assert.deepEqual(reported("big-fake.ts"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the local limits are the ones ts-standard sets", () => {
  const strip = (text: string) => text.replace(/^\s*\/\/.*$/gm, "");
  const local = JSON.parse(
    strip(readFileSync(join(root, ".oxlintrc.json"), "utf8")),
  ) as Record<string, unknown>;
  const shared = JSON.parse(
    readFileSync(
      join(root, "node_modules", "ts-standard", "oxlintrc.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  const pick = (config: Record<string, unknown>) => {
    const rules = config.rules as Record<string, unknown>;
    const overrides = config.overrides as { files: string[]; rules: object }[];
    const testOverride = overrides.find(
      ({ rules: r }) => "eslint/complexity" in r,
    );
    return {
      lines: rules["eslint/max-lines-per-function"],
      complexity: rules["eslint/complexity"],
      testOverride,
    };
  };
  assert.deepEqual(pick(local), pick(shared));
  // The scratch config the measure lints with carries the same options.
  const sharedRules = shared.rules as Record<string, unknown>;
  assert.deepEqual(measuredConfig.rules, {
    "eslint/max-lines-per-function":
      sharedRules["eslint/max-lines-per-function"],
    "eslint/complexity": sharedRules["eslint/complexity"],
    // Local to this repository, not set by ts-standard.
    ...assertionConfig,
  });
  const { lines, complexity } = pick(shared) as {
    lines: [string, { max: number }];
    complexity: [string, { max: number }];
  };
  assert.equal(functionLimits[linesRule], lines[1].max);
  assert.equal(functionLimits[complexityRule], complexity[1].max);
});

test("one oxlint run serves both rules for the same content", () => {
  const content = longFunction("cacheProbe", 205) + "// unique probe\n";
  const before = oxlintRuns();
  assert.equal(countRules[linesRule]!.measure(content), 7);
  assert.equal(countRules[complexityRule]!.measure(content), 0);
  assert.equal(oxlintRuns() - before, 1);
});
