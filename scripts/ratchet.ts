// Ratchet core: every rule is ratcheted uniformly. A violation passes only
// when the allowance has an entry for its file and rule, so a rule with no
// entries behaves as an ordinary lint error. Pure: sources are injected, and
// nothing here touches oxlint, git or the filesystem.
// See GLOSSARY.md "Ratchets".

export type Violation = {
  file: string;
  rule: string;
  line: number;
  column: number;
  message: string;
};

// A source reports the violations for the listed files, or for the whole tree
// when `files` is undefined.
export type Source = (
  files: readonly string[] | undefined
) => readonly Violation[];

// Per file, per rule: how many violations are tolerated.
export type Allowance = Record<string, Record<string, number>>;

// What the ratchet rejected: a violation the allowance does not cover, or an
// allowance entry that grew past its base.
export type Failure = Violation & { kind: "violation" | "growth" };

export type RatchetInput = {
  mode: "check" | "init" | "shrink" | "transfer" | "report";
  // Evaluate only these files; undefined evaluates the whole tree.
  files?: readonly string[];
  sources: readonly Source[];
  allowance: Allowance;
  baseAllowance?: Allowance;
  renames?: { from: string; to: string }[];
  transfer?: { from: string; to: string };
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
  files: readonly string[] | undefined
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

function sorted(allowance: Allowance): Allowance {
  const result: Allowance = {};
  for (const file of Object.keys(allowance).sort()) {
    const rules = allowance[file] ?? {};
    result[file] = Object.fromEntries(
      Object.keys(rules)
        .sort()
        .map((rule) => [rule, rules[rule] ?? 0])
    );
  }
  return result;
}

export function runRatchet(input: RatchetInput): RatchetResult {
  const violations = collect(input.sources, input.files);
  if (input.mode === "init") {
    return { ok: true, failures: [], nextAllowance: sorted(count(violations)) };
  }
  const live = count(violations);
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
          Object.entries(rules).sort(([a], [b]) => a.localeCompare(b))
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
      })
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
    .filter(({ file, rule }) => (input.allowance[file]?.[rule] ?? 0) < 1)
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
        a.rule.localeCompare(b.rule)
    );
  const growth: Failure[] = [];
  for (const [file, rules] of Object.entries(input.allowance)) {
    for (const [rule, amount] of Object.entries(rules)) {
      const base = (input.baseAllowance ?? input.allowance)[file]?.[rule] ?? 0;
      if (
        amount > base &&
        !input.renames?.some(
          ({ from, to }) =>
            to === file &&
            (input.baseAllowance?.[from]?.[rule] ?? 0) >= amount &&
            input.allowance[from] === undefined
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
  growth.sort(
    (a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule)
  );
  return {
    ok: failures.length === 0 && growth.length === 0,
    failures: [...failures, ...growth],
  };
}
