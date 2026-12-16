// The test files of a review's diff (`git diff <base>...<head>`), listed by the coordinator so it can tell whether the
// reviewer, who runs `git diff` itself, recorded reading them.
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.ts";
import { isTestPath } from "./review-findings.ts";

/** The test files the diff changes, or undefined when it cannot be listed (the review then is not flagged for it). */
export function diffTestFiles(
  repositoryPath: string,
  base: string,
  head: string,
): string[] | undefined {
  try {
    const names = execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`],
      { cwd: repositoryPath, env: gitChildEnv(), encoding: "utf8" },
    );
    return names.split("\0").filter((path) => path && isTestPath(path));
  } catch {
    return undefined;
  }
}
