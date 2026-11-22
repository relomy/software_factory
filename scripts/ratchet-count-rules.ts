// Count-valued Ratchet rules: rules whose violation carries a per-file count
// (a measure). Check mode compares a listed file's count with the same file's
// content at the merge-base. See docs/ratchet-rollout.md "Count rules".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CountCheck, CountRule } from "./ratchet.ts";
import {
  gitFile,
  readBaseFile,
  readChangedFiles,
  type BaseOptions,
  type GitRun,
} from "./ratchet-base-allowance.ts";

export const maxLinesRule = "eslint(max-lines)";

// Counts lines as Oxlint's `eslint/max-lines` does with blank and comment lines
// counted: lines end at `\n` (a lone `\r` does not end one), and a final line
// terminator does not start another line.
export function countLines(content: string): number {
  const parts = content.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.length;
}

export const countRules: Record<string, CountRule> = {
  [maxLinesRule]: {
    unit: "lines",
    // Keep equal to `eslint/max-lines` `max` in .oxlintrc.json; a test checks it.
    limit: 300,
    measure: countLines,
  },
};

// The tree being checked: the worktree by default, the index for `--staged`, or
// HEAD for `--committed`. `base` reads the comparison base's content.
export function countCheck(options: {
  git: GitRun;
  root: string;
  snapshot?: "index" | "committed";
  base: CountCheck["base"];
  changed?: CountCheck["changed"];
}): CountCheck {
  const { git, root, snapshot } = options;
  return {
    rules: countRules,
    base: options.base,
    changed: options.changed,
    head: (file) => {
      if (snapshot === "committed") return gitFile(git, `HEAD:${file}`);
      if (snapshot === "index") return gitFile(git, `:${file}`);
      try {
        return readFileSync(join(root, file), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    },
  };
}

// The check against the comparison base resolved from `options`; fails closed
// like the Allowance base when the merge-base or the changed files are unknown.
export function baseCountCheck(options: BaseOptions): CountCheck {
  return countCheck({
    ...options,
    base: readBaseFile(options),
    changed: readChangedFiles(options),
  });
}
