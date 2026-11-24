// Allowance entries that may enter without a base entry. Everything else that
// grows past the merge-base fails the growth guard in `runRatchet`.
//   - A seed: a rule that `.oxlintrc.json` enables at the head and not at the
//     base. Only the diff that first adds the rule may seed it, so the exemption
//     ends when that diff merges and graduated rules cannot be re-seeded.
//   - A conversion: a typed rule's entry on a file that Git detects as renamed
//     from JavaScript, whose `any` the JavaScript source never measured.
// Both are bounded by the live count wherever it was measured.
import { isJavaScriptPath } from "./ratchet-javascript-path.ts";
import type { Allowance } from "./ratchet.ts";

export const configFile = ".oxlintrc.json";

// The type-aware rules that flag `any` values; a test keeps them equal to the
// TypeScript override in `.oxlintrc.json`.
export const typedRules: readonly string[] = [
  "typescript(no-unsafe-argument)",
  "typescript(no-unsafe-assignment)",
  "typescript(no-unsafe-call)",
  "typescript(no-unsafe-member-access)",
  "typescript(no-unsafe-return)",
];

const disabled = new Set<unknown>(["off", "allow", 0]);

// The rules a config enables explicitly (root and overrides), as diagnostic
// codes: `typescript/no-unsafe-call` is `typescript(no-unsafe-call)`. A rule
// that only a category turns on is not listed. Fails closed on text that is not
// JSON once whole-line comments are removed.
export function configuredRules(config: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(config.replace(/^\s*\/\/.*$/gm, ""));
  } catch {
    throw new Error(
      `ratchet: cannot read ${configFile} to find introduced rules`
    );
  }
  const { rules, overrides } = (parsed ?? {}) as {
    rules?: Record<string, unknown>;
    overrides?: { rules?: Record<string, unknown> }[];
  };
  const found = new Set<string>();
  for (const table of [rules, ...(overrides ?? []).map((o) => o.rules)]) {
    for (const [id, setting] of Object.entries(table ?? {})) {
      const level: unknown = Array.isArray(setting)
        ? (setting as unknown[])[0]
        : setting;
      if (disabled.has(level)) continue;
      const [plugin, name] = id.includes("/") ? id.split("/") : ["eslint", id];
      found.add(`${plugin}(${name})`);
    }
  }
  return found;
}

// The rules enabled at the head and not at the base. A base with no config
// introduces every rule.
export function introducedRules(
  base: string | undefined,
  head: string | undefined
): Set<string> {
  const before = base === undefined ? new Set<string>() : configuredRules(base);
  return new Set(
    [...(head === undefined ? [] : configuredRules(head))].filter(
      (rule) => !before.has(rule)
    )
  );
}

export type NewEntries = {
  introduced: ReadonlySet<string>;
  renames: readonly { from: string; to: string }[];
  live: Allowance;
  // Whether this run measured the file's live count; `--staged` measures none.
  measured: (file: string) => boolean;
};

export function entryMayEnter(
  file: string,
  rule: string,
  amount: number,
  { introduced, renames, live, measured }: NewEntries
): boolean {
  const converted =
    typedRules.includes(rule) &&
    renames.some(({ from, to }) => to === file && isJavaScriptPath(from));
  if (!introduced.has(rule) && !converted) return false;
  return !measured(file) || amount <= (live[file]?.[rule] ?? 0);
}
