// Transfer-time guard for a file whose only Allowance entry is `typescript-only`.
// Dropping that entry leaves no source-to-destination record, so the staged and
// committed checks cannot tell the move from an independent deletion and
// addition; Git's rename detection is verified here, once, before the entry goes.
import { isJavaScriptPath } from "./ratchet-javascript-path.ts";
import { typedRules } from "./ratchet-new-entries.ts";
import { mergeAllowances } from "./ratchet-typescript.ts";
import type { Allowance, Violation } from "./ratchet.ts";
import {
  BaseAllowanceError,
  readRenames,
  type GitRun,
} from "./ratchet-base-allowance.ts";

// Why the transfer must not drop `from`'s entry, or undefined when it may.
export function typeScriptTransferRefusal(
  from: string,
  to: string,
  options: { root: string; git: GitRun; baseRef?: string },
): string | undefined {
  if (from === to) return `${from} and ${to} are the same file`;
  if (!to.endsWith(".ts")) {
    return `${to}: destination must end in .ts for a typescript-only transfer`;
  }
  try {
    if (readRenames(options).some((r) => r.from === from && r.to === to)) {
      return undefined;
    }
  } catch (error) {
    if (!(error instanceof BaseAllowanceError)) throw error;
    return error.message;
  }
  return `Git must detect ${from} as a rename to ${to} before its typescript-only entry is dropped; stage the rename (git mv) and keep it above Git's similarity threshold`;
}

// The Allowance after a conversion: the typed rules' live counts for `to`, which
// Git detected as renamed from the JavaScript file `from`. The JavaScript source
// never measured those `any` uses, so there is no entry to carry; the growth
// guard admits the new entry because it is a rename from JavaScript.
export function seedConversion(
  allowance: Allowance,
  from: string,
  to: string,
  violations: readonly Violation[],
): Allowance {
  if (!isJavaScriptPath(from) || isJavaScriptPath(to)) return allowance;
  const counts: Record<string, number> = {};
  for (const { file, rule } of violations) {
    if (file === to && typedRules.includes(rule)) {
      counts[rule] = (counts[rule] ?? 0) + 1;
    }
  }
  return Object.keys(counts).length === 0
    ? allowance
    : mergeAllowances(allowance, { [to]: { ...allowance[to], ...counts } });
}

// The message `--transfer` adds after seeding, or undefined when it seeded nothing.
// The count is what seeding wrote: a typed rule whose entry for `to` differs from
// `before` (new, or replaced by the live count), whatever the entry was before.
export function seededMessage(
  before: Allowance,
  after: Allowance,
  to: string,
): string | undefined {
  const seeded = typedRules.reduce((sum, rule) => {
    const written = after[to]?.[rule] ?? 0;
    return written !== (before[to]?.[rule] ?? 0) ? sum + written : sum;
  }, 0);
  return seeded > 0
    ? `seeded ${seeded} typed entries on ${to}; step 3 aims for none`
    : undefined;
}
