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
