// Count-valued Ratchet rules, when a real lint rule needs a per-file measure.
// The generic comparison mechanism is exercised with injected rules in ratchet-count.test.ts.
//
// Every count here comes from oxlint, which `measure` cannot ask for the checked
// tree: it receives only a file's text. It lints that text alone, in a scratch
// directory. For function length and complexity it uses ts-standard's limits and
// sums how far each reported function is past its limit. The ratchet reads
// `.oxlintrc.json` without following `extends`, so that file names both rules
// too; ratchet-count-rules.test.ts fails when any of these limits differ from
// the ones in ts-standard. For type assertions and non-null assertions it counts
// the diagnostics, with disable comments neutralised: neither rule has an escape
// hatch.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOxlintJson } from "./ratchet-oxlint.ts";
import { syntaxErrorRule, type CountRule } from "./ratchet.ts";

export const linesRule = "eslint(max-lines-per-function)";
export const complexityRule = "eslint(complexity)";

export const castRule = "typescript(consistent-type-assertions)";
export const nonNullRule = "typescript(no-non-null-assertion)";
const assertionRules = [castRule, nonNullRule];

export const assertionConfig = {
  "typescript/consistent-type-assertions": [
    "error",
    { assertionStyle: "never" },
  ],
  "typescript/no-non-null-assertion": "error",
};

// oxlint has no option to ignore inline disable comments, so the directive is
// misspelt before linting. Same length, so every position is unchanged.
export const neutraliseDisables = (content: string) =>
  content.replace(/\b(oxlint|eslint)-disable/g, "$1-_isable");

export const functionLimits = {
  [linesRule]: 200,
  [complexityRule]: 40,
};

export const measuredConfig = {
  rules: {
    "eslint/max-lines-per-function": [
      "error",
      {
        max: functionLimits[linesRule],
        skipBlankLines: true,
        skipComments: true,
      },
    ],
    "eslint/complexity": ["error", { max: functionLimits[complexityRule] }],
    ...assertionConfig,
  },
};

const oxlint = join(
  import.meta.dirname,
  "..",
  "node_modules",
  ".bin",
  "oxlint",
);

// How oxlint 1.94.0 (pinned in package.json) words a function that is over a
// limit, in the `message` of its `--format json` diagnostics:
//   The function `f` has too many lines (253). Maximum allowed is 200.
//   function `f` has a complexity of 51. Maximum allowed is 40.
// The agreement test in ratchet-count-rules.test.ts lints repository files
// with real oxlint, so a reworded message fails there instead of reading as 0.
const sizeOf: Record<string, { pattern: RegExp; limit: number }> = {
  [linesRule]: {
    pattern: /too many lines \((\d+)\)/,
    limit: functionLimits[linesRule],
  },
  [complexityRule]: {
    pattern: /complexity of (\d+)/,
    limit: functionLimits[complexityRule],
  },
};

let lintRuns = 0;
// How many times oxlint has been spawned; the cache test reads it.
export const oxlintRuns = () => lintRuns;

function lint(dir: string, name: string, content: string) {
  lintRuns++;
  const file = join(dir, name);
  const config = join(dir, "oxlintrc.json");
  writeFileSync(file, content);
  writeFileSync(config, JSON.stringify(measuredConfig));
  const result = spawnSync(
    oxlint,
    ["--config", config, "--format", "json", file],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  const violations = parseOxlintJson(result.stdout);
  const syntaxError = violations.find(({ rule }) => rule === syntaxErrorRule);
  if (syntaxError) throw new Error(syntaxError.message);
  return violations;
}

// Each text is measured once per rule, at the head and at the base, so the
// results are kept: one oxlint run serves every rule.
const measured = new Map<string, Record<string, number>>();

function excessOver(content: string): Record<string, number> {
  let excess = measured.get(content);
  if (!excess) {
    excess = measureWithOxlint(content);
    measured.set(content, excess);
  }
  return excess;
}

function measureWithOxlint(content: string): Record<string, number> {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-count-"));
  try {
    // `lint` throws on a syntax error, which would otherwise read as no excess.
    // JSX is one in a .ts file: the text is retried as .tsx, and a second
    // failure propagates.
    let violations;
    try {
      violations = lint(dir, "measured.ts", content);
    } catch (asTs) {
      try {
        violations = lint(dir, "measured.tsx", content);
      } catch (asTsx) {
        // Report both failures; the .ts one is the first thing the text did wrong.
        throw new Error(
          `oxlint could not parse the content as .ts (${String(asTs)}) or .tsx`,
          { cause: asTsx },
        );
      }
    }
    const excess: Record<string, number> = {};
    for (const { rule, message } of violations) {
      if (assertionRules.includes(rule)) excess[rule] = (excess[rule] ?? 0) + 1;
      const bySize = sizeOf[rule];
      if (!bySize) continue;
      const size = Number(bySize.pattern.exec(message)?.[1]);
      excess[rule] = (excess[rule] ?? 0) + size - bySize.limit;
    }
    return excess;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertionRule(rule: string, unit: string) {
  return {
    unit,
    limit: 0,
    measure: (content: string) =>
      excessOver(neutraliseDisables(content))[rule] ?? 0,
  } satisfies CountRule;
}

function excessRule(rule: keyof typeof functionLimits, unit: string) {
  return {
    unit,
    // Any excess is a violation; the limit is already inside the measure.
    limit: 0,
    measure: (content: string) => excessOver(content)[rule] ?? 0,
  } satisfies CountRule;
}

export const countRules: Record<string, CountRule> = {
  [linesRule]: excessRule(linesRule, "lines over the function limit"),
  [complexityRule]: excessRule(
    complexityRule,
    "complexity over the function limit",
  ),
  [castRule]: assertionRule(castRule, "type assertions"),
  [nonNullRule]: assertionRule(nonNullRule, "non-null assertions"),
};
