// Ratchet core: a rule whose violations may never increase. Pure: sources are
// injected, and nothing here touches oxlint, git or the filesystem.
// See GLOSSARY.md "Ratchets".

export type Violation = { file: string; rule: string };

// A source reports the violations for the listed files, or for the whole tree
// when `files` is undefined.
export type Source = (
  files: readonly string[] | undefined
) => readonly Violation[];

// Per file, per rule: how many violations are tolerated.
export type Allowance = Record<string, Record<string, number>>;

export type Failure = { file: string; rule: string; reason: "new-violation" };

export type RatchetInput = {
  mode: "check" | "init";
  // Evaluate only these files; undefined evaluates the whole tree.
  files?: readonly string[];
  sources: readonly Source[];
  allowance: Allowance;
};

export type RatchetResult = {
  ok: boolean;
  failures: Failure[];
  // Set by modes that produce an allowance (init).
  nextAllowance?: Allowance;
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
  // An allowance entry exempts its file and rule as a whole, so a grandfathered
  // file may grow. Deleting the entry while the violation remains fails.
  const failures: Failure[] = [];
  for (const [file, rules] of Object.entries(count(violations))) {
    for (const rule of Object.keys(rules)) {
      if ((input.allowance[file]?.[rule] ?? 0) < 1) {
        failures.push({ file, rule, reason: "new-violation" });
      }
    }
  }
  failures.sort(
    (a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule)
  );
  return { ok: failures.length === 0, failures };
}
