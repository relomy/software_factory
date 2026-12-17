// The Allowance growth guard: an entry may not exceed the same entry at the
// merge-base, except where a rename carries it or ratchet-new-entries.ts lets it
// enter (a seed or a conversion).
import { entryMayEnter, seedableRules } from "./ratchet-new-entries.ts";
import type { Allowance, Failure, RatchetInput } from "./ratchet.ts";

export function allowanceGrowth(
  input: RatchetInput,
  live: Allowance,
): Failure[] {
  const growth: Failure[] = [];
  const introduced = seedableRules(
    input.introduced ?? new Set(),
    input.baseAllowance ?? {},
  );
  for (const [file, rules] of Object.entries(input.allowance)) {
    for (const [rule, amount] of Object.entries(rules)) {
      const base = (input.baseAllowance ?? input.allowance)[file]?.[rule] ?? 0;
      if (
        amount > base &&
        !entryMayEnter(file, rule, amount, {
          introduced,
          renames: input.renames ?? [],
          live,
          measured: (path) =>
            input.sources.length > 0 &&
            (input.files === undefined || input.files.includes(path)),
        }) &&
        !input.renames?.some(
          ({ from, to }) =>
            to === file &&
            (input.baseAllowance?.[from]?.[rule] ?? 0) >= amount &&
            input.allowance[from] === undefined,
        )
      ) {
        growth.push({
          kind: "growth",
          file,
          rule,
          line: 1,
          column: 1,
          message: `allowance grew from ${base} to ${amount}`,
        });
      }
    }
  }
  return growth;
}
