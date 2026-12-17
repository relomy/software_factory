import { isJavaScriptPath } from "./ratchet-javascript-path.ts";
import type { GitRun } from "./ratchet-base-allowance.ts";
import {
  runRatchet,
  type Allowance,
  type Failure,
  type Source,
} from "./ratchet.ts";

export const typescriptRule = "typescript-only";

export function trackedJavaScript(git: GitRun, revision?: string): string[] {
  const args = revision
    ? ["ls-tree", "-rz", "--full-tree", revision]
    : ["ls-files", "--stage", "-z"];
  const placeholders = revision ? new Set<string>() : intentToAdd(git);
  return [
    ...new Set(
      git(...args)
        .split("\0")
        .flatMap((entry) => {
          const tab = entry.indexOf("\t");
          const path = entry.slice(tab + 1);
          return /^(100|120)/.test(entry) &&
            isJavaScriptPath(path) &&
            !placeholders.has(path)
            ? [path]
            : [];
        }),
    ),
  ].sort();
}

function intentToAdd(git: GitRun): Set<string> {
  const args = ["diff", "--cached", "--no-renames", "--name-status", "-z"];
  const changes = (visibility: string) => {
    const fields = git(...args, visibility).split("\0");
    const statuses = new Map<string, string>();
    for (let index = 0; index + 1 < fields.length; index += 2) {
      statuses.set(fields[index + 1]!, fields[index]!);
    }
    return statuses;
  };
  const staged = changes("--ita-invisible-in-index");
  const visible = changes("--ita-visible-in-index");
  // A placeholder can also occupy a path removed from the index since HEAD.
  const paths = new Set([...visible.keys(), ...staged.keys()]);
  return new Set(
    [...paths].filter(
      (path) =>
        (visible.get(path) === "A" && !staged.has(path)) ||
        (staged.get(path) === "D" && visible.get(path) !== "D"),
    ),
  );
}

export function typescriptSource(paths: readonly string[]): Source {
  return () =>
    paths.map((file) => ({
      file,
      rule: typescriptRule,
      line: 1,
      column: 1,
      message: "Use TypeScript for new code paths.",
    }));
}

export function typescriptAllowance(allowance: Allowance): Allowance {
  return Object.fromEntries(
    Object.entries(allowance).flatMap(([file, rules]) =>
      rules[typescriptRule] !== undefined
        ? [[file, { [typescriptRule]: rules[typescriptRule] }]]
        : [],
    ),
  );
}

export function lintAllowance(allowance: Allowance): Allowance {
  return Object.fromEntries(
    Object.entries(allowance).flatMap(([file, rules]) => {
      const { [typescriptRule]: _typescript, ...lint } = rules;
      return Object.keys(lint).length > 0 ? [[file, lint]] : [];
    }),
  );
}

export function checkTypeScript(
  paths: readonly string[],
  allowance: Allowance,
  baseAllowance: Allowance,
): Failure[] {
  const { failures } = runRatchet({
    mode: "check",
    sources: [typescriptSource(paths)],
    allowance: typescriptAllowance(allowance),
    baseAllowance: typescriptAllowance(baseAllowance),
  });
  const live = new Set(paths);
  for (const file of Object.keys(typescriptAllowance(allowance))) {
    if (!live.has(file)) {
      failures.push({
        file,
        rule: typescriptRule,
        kind: "violation",
        line: 1,
        column: 1,
        message:
          "Remove the allowance entry for this path, which no longer contains tracked JavaScript.",
      });
    }
  }
  return failures;
}

export function intersectTypeScriptAllowances(
  base: Allowance,
  head: Allowance,
): Allowance {
  return Object.fromEntries(
    Object.entries(typescriptAllowance(base)).flatMap(([path, rules]) => {
      const count = head[path]?.[typescriptRule];
      return count === undefined
        ? []
        : [
            [
              path,
              { [typescriptRule]: Math.min(count, rules[typescriptRule]!) },
            ],
          ];
    }),
  );
}

export function mergeAllowances(
  lint: Allowance,
  typescript: Allowance,
): Allowance {
  return Object.fromEntries(
    [...new Set([...Object.keys(lint), ...Object.keys(typescript)])]
      .sort()
      .map((file) => [file, { ...lint[file], ...typescript[file] }]),
  );
}

// The TypeScript-only entries that survive a transfer. The rule does not apply
// to a TypeScript path, so the source's entry drops with the move.
export function transferredTypeScript(
  allowance: Allowance,
  from: string,
  to: string,
): Allowance {
  const { [from]: _source, ...rest } = typescriptAllowance(allowance);
  return isJavaScriptPath(to) ? typescriptAllowance(allowance) : rest;
}
