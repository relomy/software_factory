// The test files of a review's diff (`git diff <base>...<head>`), listed by the coordinator so it can tell whether the
// reviewer, who runs `git diff` itself, recorded reading them.
import { isTestPath } from "./review-evidence.ts";

/** Runs git in a directory and returns its output; `hostGit` in `host-git.ts` is the production one. */
export type GitRunner = (cwd: string, ...args: string[]) => string;

/** The test files the diff changes, or undefined when it cannot be listed (the review then is not flagged for it). */
export function diffTestFiles(
  git: GitRunner,
  repositoryPath: string,
  base: string,
  head: string,
): string[] | undefined {
  try {
    const names = git(
      repositoryPath,
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${base}...${head}`,
    );
    return names.split("\0").filter((path) => path && isTestPath(path));
  } catch {
    return undefined;
  }
}

// A changed line that holds an assertion: moving a test file may change its imports and paths, not these.
const ASSERTION = /\b(?:assert|expect|should)\b/u;

const changedLines = (patch: string) =>
  patch
    .split("\n")
    .filter(
      (line) =>
        /^[+-]/u.test(line) &&
        !line.startsWith("+++") &&
        !line.startsWith("---"),
    );

/** The test files `git diff -M` detects as renamed with their assertions unchanged (a move): a rename with nothing
 * changed, or whose changed lines hold no assertion. A renamed file with a changed assertion is not one, and neither
 * is any file when git fails. The audit asks no `red` or `couldNotRun` row for a move, at
 * either path: both the old and the new path are listed, as the diff lists both. */
export function movedTestFiles(
  git: GitRunner,
  repositoryPath: string,
  base: string,
  head: string,
): string[] {
  try {
    const tokens = git(
      repositoryPath,
      "diff",
      "-M",
      "--name-status",
      "-z",
      `${base}...${head}`,
    ).split("\0");
    const moved: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const status = tokens[index] ?? "";
      if (!status.startsWith("R") && !status.startsWith("C")) {
        index += 1;
        continue;
      }
      const from = tokens[index + 1] ?? "";
      const to = tokens[index + 2] ?? "";
      index += 2;
      if (!status.startsWith("R") || !isTestPath(to)) continue;
      const pure = status === "R100";
      if (
        pure ||
        !changedLines(
          git(
            repositoryPath,
            "diff",
            "-M",
            "--unified=0",
            `${base}...${head}`,
            "--",
            from,
            to,
          ),
        ).some((line) => ASSERTION.test(line))
      )
        moved.push(from, to);
    }
    return moved;
  } catch {
    return [];
  }
}
