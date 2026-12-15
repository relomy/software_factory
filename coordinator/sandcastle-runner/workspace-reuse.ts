// Whether opening the task workspace reused a worktree an earlier attempt left on the task branch, and in what state:
// the head it found and whether Sandcastle's fetch before reusing it failed. It only observes; reuse proceeds exactly as
// Sandcastle does it, and `workspace-checks.ts` still checks the head. Private to `task-workspace.ts`.
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../git-env.ts";
import type { WorkspaceRecord } from "../run-task-types.ts";

// Sandcastle logs this when `git fetch origin <branch>` fails before it reuses the worktree; it keeps no git output.
const FETCH_FAILED = "Could not fetch from origin";

// The HEAD of the worktree checked out on `branch`, or null when none is; throws when the worktrees cannot be listed.
export function findBranchWorktreeHead(
  gitToolPath: string,
  repositoryPath: string,
  branch: string,
) {
  const listing = execFileSync(
    gitToolPath,
    ["worktree", "list", "--porcelain"],
    { cwd: repositoryPath, encoding: "utf8", env: gitChildEnv() },
  );
  for (const entry of listing.split("\n\n")) {
    const lines = entry.split("\n");
    if (lines.includes(`branch refs/heads/${branch}`))
      return (
        lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length) ??
        null
      );
  }
  return null;
}

// Runs `create` and reports whether it reused a worktree. Console output still reaches the console.
export async function observeWorktreeCreation<Result>(
  {
    foundHead,
    expectedHead,
  }: { foundHead: string | null; expectedHead: string | undefined },
  create: () => Promise<Result>,
): Promise<{ result: Result; record: WorkspaceRecord }> {
  let fetchFailed = false;
  const { log, warn } = console;
  const watch =
    (write: typeof console.log) =>
    (...args: unknown[]) => {
      if (String(args[0]).startsWith(FETCH_FAILED)) fetchFailed = true;
      write.apply(console, args);
    };
  console.log = watch(log);
  console.warn = watch(warn);
  try {
    const result = await create();
    return {
      result,
      record: {
        kind: foundHead === null ? "fresh" : "reused",
        foundHead,
        expectedHead: expectedHead ?? null,
        fetchFailed,
      },
    };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}
