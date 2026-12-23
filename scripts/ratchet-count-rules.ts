// Count-valued Ratchet rules, when a real lint rule needs a per-file measure.
// The generic comparison mechanism is exercised with injected rules in ratchet-count.test.ts.
//
// Function length and complexity come from oxlint, which `measure` cannot ask
// for the checked tree: it receives only a file's text. It lints that text
// alone, in a scratch directory, with the two rules at ts-standard's limits, and
// sums how far each reported function is past its limit. The ratchet reads
// `.oxlintrc.json` without following `extends`, so that file names both rules
// too; ratchet-count-rules.test.ts fails when any of these limits differ from
// the ones in ts-standard.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CountRule } from "./ratchet.ts";

export const linesRule = "eslint(max-lines-per-function)";
export const complexityRule = "eslint(complexity)";

export const functionLimits = {
  [linesRule]: 200,
  [complexityRule]: 40,
};

const measuredConfig = {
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
  },
};

const oxlint = join(
  import.meta.dirname,
  "..",
  "node_modules",
  ".bin",
  "oxlint",
);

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

function excessOver(content: string): Record<string, number> {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-count-"));
  try {
    const file = join(dir, "measured.ts");
    const config = join(dir, "oxlintrc.json");
    writeFileSync(file, content);
    writeFileSync(config, JSON.stringify(measuredConfig));
    const result = spawnSync(
      oxlint,
      ["--config", config, "--format", "json", file],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    if (result.error) throw result.error;
    const parsed = JSON.parse(result.stdout) as {
      diagnostics: { code: string; message: string }[];
    };
    const excess: Record<string, number> = {};
    for (const { code, message } of parsed.diagnostics) {
      const measured = sizeOf[code];
      if (!measured) continue;
      const size = Number(measured.pattern.exec(message)?.[1]);
      excess[code] = (excess[code] ?? 0) + size - measured.limit;
    }
    return excess;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
};
