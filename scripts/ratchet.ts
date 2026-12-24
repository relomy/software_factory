// Ratchet core: every rule is ratcheted uniformly. A violation passes only
// when the allowance has an entry for its file and rule, so a rule with no
// entries behaves as an ordinary lint error. The one exception is `syntax-error`
// (`syntaxErrorRule`): it always fails, whatever the allowance lists, and no
// mode records it. Pure: sources are injected, and nothing here touches oxlint,
// git or the filesystem.
// See GLOSSARY.md "Ratchets".
import { allowanceGrowth } from "./ratchet-growth.ts";

export type Violation = {
  file: string;
  rule: string;
  line: number;
  column: number;
  message: string;
};

// The rule of a diagnostic oxlint gives no code, which is a syntax error. It is
// never exempted by an allowance and never written to one.
export const syntaxErrorRule = "syntax-error";

// A source reports the violations for the listed files, or for the whole tree
// when `files` is undefined.
export type Source = (
  files: readonly string[] | undefined,
) => readonly Violation[];

// Per file, per rule: how many violations are tolerated.
export type Allowance = Record<string, Record<string, number>>;

// What the ratchet rejected: a violation the allowance does not cover, an
// allowance entry that grew past its base, or a listed file of a count-valued
// rule whose count grew past the merge-base.
export type Failure = Violation & { kind: "violation" | "growth" | "count" };

// A rule whose violations carry a per-file count. A file violates it when its
// count passes `limit`; its Allowance entry then exempts the file only while
// the count does not grow past the same file's count at the merge-base.
export type CountRule = {
  unit: string;
  limit: number;
  measure: (content: string) => number;
};

export type CountCheck = {
  rules: Record<string, CountRule>;
  // The file's content in the checked tree, or undefined when it is absent.
  head: (file: string) => string | undefined;
  // The file's content at the merge-base, or undefined when it has none.
  base: (file: string) => string | undefined;
  // The files that differ from the base, when known; the others cannot have
  // grown, so they are not compared. Undefined compares every listed file.
  changed?: ReadonlySet<string>;
};

export type RatchetInput = {
  mode: "check" | "init" | "shrink" | "transfer" | "report";
  // Evaluate only these files; undefined evaluates the whole tree.
  files?: readonly string[];
  sources: readonly Source[];
  allowance: Allowance;
  baseAllowance?: Allowance;
  renames?: { from: string; to: string }[];
  transfer?: { from: string; to: string };
  counts?: CountCheck;
  // Rules that `.oxlintrc.json` enables at the head and not at the base: their
  // entries may seed past the base up to the live count (ratchet-new-entries.ts).
  introduced?: ReadonlySet<string>;
};

export type RatchetResult = {
  ok: boolean;
  failures: Failure[];
  // Set by modes that produce an allowance (init).
  nextAllowance?: Allowance;
  // Set by transfer: why it refused, or which rules and counts it moved.
  reason?: string;
  moved?: Record<string, number>;
  report?: { rules: Record<string, { files: number; violations: number }> };
};

function collect(
  sources: readonly Source[],
  files: readonly string[] | undefined,
): Violation[] {
  const scope = files === undefined ? undefined : new Set(files);
  return sources
    .flatMap((source) => source(files))
    .filter(({ file }) => scope === undefined || scope.has(file));
}

function count(violations: readonly Violation[]): Allowance {
  const counts: Allowance = {};
  for (const { file, rule } of violations) {
    const rules = (counts[file] ??= {});
    rules[rule] = (rules[rule] ?? 0) + 1;
  }
  return counts;
}

// A count-valued rule's entry is an exemption, not a stored number: it stays 1.
function exemptions(allowance: Allowance, counts?: CountCheck): Allowance {
  if (!counts) return allowance;
  return Object.fromEntries(
    Object.entries(allowance).map(([file, rules]) => [
      file,
      Object.fromEntries(
        Object.entries(rules).map(([rule, amount]) => [
          rule,
          rule in counts.rules ? 1 : amount,
        ]),
      ),
    ]),
  );
}

function sorted(allowance: Allowance): Allowance {
  const result: Allowance = {};
  for (const file of Object.keys(allowance).sort()) {
    const rules = allowance[file] ?? {};
    result[file] = Object.fromEntries(
      Object.keys(rules)
        .sort()
        .map((rule) => [rule, rules[rule] ?? 0]),
    );
  }
  return result;
}

// Compares each listed file of a count-valued rule with its content at the
// merge-base, read from the renamed-from path after a rename. A file that no
// longer violates (absent, or at or under the limit) is an obsolete entry and is
// not compared. A violating file with no base content (new, or renamed past the
// similarity threshold) gets no free pass, even when the base Allowance already
// lists its path.
function countGrowth(input: RatchetInput): Failure[] {
  const { counts } = input;
  if (!counts) return [];
  const failures: Failure[] = [];
  for (const [file, rules] of Object.entries(input.allowance)) {
    if (input.files !== undefined && !input.files.includes(file)) continue;
    if (counts.changed !== undefined && !counts.changed.has(file)) continue;
    const from = input.renames?.find(({ to }) => to === file)?.from ?? file;
    for (const rule of Object.keys(rules)) {
      const spec = counts.rules[rule];
      if (!spec) continue;
      const content = counts.head(file);
      if (content === undefined) continue;
      const head = spec.measure(content);
      if (head <= spec.limit) continue;
      const baseContent = counts.base(from);
      const base =
        baseContent === undefined ? undefined : spec.measure(baseContent);
      if (base !== undefined && head <= base) continue;
      failures.push({
        kind: "count",
        file,
        rule,
        line: 1,
        column: 1,
        message:
          base === undefined
            ? `${head} ${spec.unit} and no content at the merge-base`
            : `grew from ${base} to ${head} ${spec.unit}`,
      });
    }
  }
  return failures;
}

// oxlint stops at a syntax error, so the file's other violations are unseen and
// its live counts are wrong. A mode that writes the allowance refuses instead of
// dropping the entries the hidden violations still need.
function syntaxErrorRefusal(violations: readonly Violation[]): string {
  const files = [
    ...new Set(
      violations
        .filter(({ rule }) => rule === syntaxErrorRule)
        .map((v) => v.file),
    ),
  ].sort();
  return `syntax error in ${files.join(", ")}; fix it before rewriting the allowance`;
}

export function runRatchet(input: RatchetInput): RatchetResult {
  const violations = collect(input.sources, input.files);
  const recordable = violations.filter(({ rule }) => rule !== syntaxErrorRule);
  const writes = ["init", "shrink", "transfer"].includes(input.mode);
  if (writes && recordable.length < violations.length) {
    return {
      ok: false,
      failures: [],
      reason: syntaxErrorRefusal(violations),
    };
  }
  if (input.mode === "init") {
    return {
      ok: true,
      failures: [],
      nextAllowance: sorted(exemptions(count(recordable), input.counts)),
    };
  }
  const live = count(recordable);
  if (input.mode === "report") {
    const rules: Record<string, { files: number; violations: number }> = {};
    for (const fileRules of Object.values(live)) {
      for (const [rule, amount] of Object.entries(fileRules)) {
        const row = (rules[rule] ??= { files: 0, violations: 0 });
        row.files++;
        row.violations += amount;
      }
    }
    return {
      ok: true,
      failures: [],
      report: {
        rules: Object.fromEntries(
          Object.entries(rules).sort(([a], [b]) => a.localeCompare(b)),
        ),
      },
    };
  }
  if (input.mode === "shrink") {
    const next: Allowance = {};
    for (const [file, rules] of Object.entries(input.allowance)) {
      if (input.files !== undefined && !input.files.includes(file)) {
        next[file] = { ...rules };
        continue;
      }
      for (const [rule, amount] of Object.entries(rules)) {
        const kept = Math.min(amount, live[file]?.[rule] ?? 0);
        if (kept > 0) (next[file] ??= {})[rule] = kept;
      }
    }
    return { ok: true, failures: [], nextAllowance: sorted(next) };
  }
  if (input.mode === "transfer") {
    const { from, to } = input.transfer ?? { from: "", to: "" };
    const refuse = (reason: string): RatchetResult => ({
      ok: false,
      failures: [],
      reason,
    });
    const source = input.allowance[from];
    if (from === to) return refuse(`${from} and ${to} are the same file`);
    if (!source) return refuse(`${from} has no allowance entry`);
    if (input.allowance[to]) {
      return refuse(`${to} already has an allowance entry`);
    }
    const carried = Object.fromEntries(
      Object.entries(source).flatMap(([rule, n]) => {
        const amount = Math.min(n, live[to]?.[rule] ?? 0);
        return amount > 0 ? [[rule, amount]] : [];
      }),
    );
    if (Object.keys(carried).length === 0) {
      return refuse(`${to} has no live violation of the rules in ${from}`);
    }
    const next = { ...input.allowance };
    delete next[from];
    next[to] = carried;
    return {
      ok: true,
      failures: [],
      nextAllowance: sorted(next),
      moved: carried,
    };
  }
  // An allowance entry exempts its file and rule as a whole, so a grandfathered
  // file may grow. Deleting the entry while the violation remains fails.
  const failures = violations
    .filter(
      ({ file, rule }) =>
        rule === syntaxErrorRule || (input.allowance[file]?.[rule] ?? 0) < 1,
    )
    .map(({ file, rule, line, column, message }): Failure => ({
      file,
      rule,
      line,
      column,
      message,
      kind: "violation",
    }))
    .sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.column - b.column ||
        a.rule.localeCompare(b.rule),
    );
  const growth = allowanceGrowth(input, live);
  // A new Allowance entry already fails the growth guard; report it once.
  growth.push(
    ...countGrowth(input).filter(
      (failure) =>
        !growth.some(
          ({ file, rule }) => file === failure.file && rule === failure.rule,
        ),
    ),
  );
  growth.sort(
    (a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule),
  );
  return {
    ok: failures.length === 0 && growth.length === 0,
    failures: [...failures, ...growth],
  };
}
