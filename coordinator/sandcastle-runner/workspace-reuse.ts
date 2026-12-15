// Whether opening the task workspace reused a worktree an earlier attempt left on the task branch, and in what state:
// the head it found and whether Sandcastle's fetch before reusing it failed. It only observes; reuse proceeds exactly as
// Sandcastle does it, and `workspace-checks.ts` still checks the head. Private to `task-workspace.ts`.
import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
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

// Runs `create`, then hands `record` what it observed, whether `create` returned or threw (an error still propagates
// unchanged). Console output still reaches the console. Sandcastle 0.18 has no structured signal for the fetch, only
// its log line, so the record says whether that warning was seen, never that the fetch succeeded.
export async function observeWorktreeCreation<Result>(
  {
    foundHead,
    expectedHead,
  }: { foundHead: string | null; expectedHead: string | undefined },
  create: () => Promise<Result>,
  record: (workspace: WorkspaceRecord) => Promise<unknown>,
): Promise<Result> {
  let warned = false;
  const { log, warn } = console;
  const watch =
    (write: typeof console.log) =>
    (...args: unknown[]) => {
      if (
        typeof args[0] === "string" &&
        stripVTControlCharacters(args[0]).includes(FETCH_FAILED)
      )
        warned = true;
      write.apply(console, args);
    };
  const watchedLog = watch(log);
  const watchedWarn = watch(warn);
  console.log = watchedLog;
  console.warn = watchedWarn;
  const observed = (): WorkspaceRecord => ({
    kind: foundHead === null ? "fresh" : "reused",
    foundHead,
    expectedHead: expectedHead ?? null,
    fetchWarning: warned ? "seen" : "not-seen",
  });
  let result: Result;
  try {
    result = await create();
  } catch (error) {
    restore();
    // Whatever is known still reaches the run state; a failure to save it must not replace the creation error.
    await record(observed()).catch(() => {});
    throw error;
  } finally {
    restore();
  }
  await record(observed());
  return result;

  // Puts back exactly what this entry captured, and only when nothing patched over its own patch since.
  function restore() {
    if (console.log === watchedLog) console.log = log;
    if (console.warn === watchedWarn) console.warn = warn;
  }
}
