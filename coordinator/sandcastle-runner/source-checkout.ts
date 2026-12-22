// What the task workspace does on the host to the source checkout it opens from: make it ignore Sandcastle's own
// output, give a new task worktree the repository's hooks, and remove a throwaway worktree with its branch. Private to
// `coordinator/sandcastle-runner.ts`; only the task workspace calls it.
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../git-env.ts";
import {
  describeSandboxHooks,
  provisionSandboxHooks,
} from "../sandbox-hooks.ts";
import { ensureSandcastleIgnore } from "../sandcastle-ignore.ts";
import type { Diagnostics } from "./diagnostics.ts";

// The source checkout and the git the workspace runs on it.
export interface SourceCheckout {
  gitToolPath: string;
  sourcePath: string;
}
// Where an outcome is recorded: the private diagnostics, under the task's ID, then the engine.
export interface OutcomeRecording {
  taskId: string;
  diagnostics: Pick<Diagnostics, "write" | "sandcastleIgnore" | "sandboxHooks">;
}
type Outcome = ((outcome: unknown) => unknown) | undefined;

// Records whether the source checkout ignores Sandcastle's own output (see sandcastle-ignore.ts).
export async function prepareSandcastleIgnore(
  { gitToolPath, sourcePath }: SourceCheckout,
  { taskId, diagnostics }: OutcomeRecording,
  recordSandcastleIgnore: Outcome,
) {
  const outcome = await ensureSandcastleIgnore({
    repositoryPath: sourcePath,
    git: (cwd: string, ...args: string[]) =>
      execFileSync(gitToolPath, args, {
        cwd,
        encoding: "utf8",
        env: gitChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
  });
  await diagnostics.write(
    diagnostics.sandcastleIgnore,
    `${JSON.stringify({ taskId, ...outcome }, null, 2)}\n`,
  );
  await recordSandcastleIgnore?.(outcome);
}

// The outcome goes to the diagnostics and the engine, so a model commit without the repository's hooks is never silent.
export async function prepareSandboxHooks(
  { gitToolPath, sourcePath }: SourceCheckout,
  { taskId, diagnostics }: OutcomeRecording,
  worktreePath: string,
  recordSandboxHooks: Outcome,
) {
  const outcome = await provisionSandboxHooks({
    sourcePath,
    worktreePath,
    git: (cwd: string, ...args: string[]) =>
      execFileSync(gitToolPath, args, {
        cwd,
        encoding: "utf8",
        env: gitChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
  });
  await diagnostics.write(
    diagnostics.sandboxHooks,
    `${JSON.stringify({ taskId, ...outcome }, null, 2)}\n`,
  );
  // Also on stderr, so an operator watching the run sees commits ran without hooks before the report is read.
  if (outcome.outcome === "unavailable")
    console.error(describeSandboxHooks(outcome));
  await recordSandboxHooks?.(outcome);
}

// Host-side removal of a throwaway worktree and its branch, each step tolerating "already gone", so the source
// checkout's refs end as they began. Without a `worktreePath`, every worktree that has the branch checked out goes: a
// leftover of an earlier review, whose path is not known.
export function discardWorktree(
  { gitToolPath, sourcePath }: SourceCheckout,
  { worktreePath, branch }: { worktreePath?: string; branch: string },
) {
  const git = (args: string[]) => {
    try {
      return execFileSync(gitToolPath, args, {
        cwd: sourcePath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: gitChildEnv(),
      });
    } catch {
      // Already removed by Sandcastle: nothing to do.
      return "";
    }
  };
  const paths = worktreePath
    ? [worktreePath]
    : git(["worktree", "list", "--porcelain"])
        .split("\n\n")
        .flatMap((entry) => {
          const lines = entry.split("\n");
          const path = lines
            .find((line) => line.startsWith("worktree "))
            ?.slice("worktree ".length);
          return path && lines.includes(`branch refs/heads/${branch}`)
            ? [path]
            : [];
        });
  for (const path of paths) git(["worktree", "remove", "--force", path]);
  git(["worktree", "prune"]);
  git(["branch", "-D", branch]);
}

// Whether the worktree is checked out at the commit `revision` names in the source checkout.
export function worktreeIsAt(
  { gitToolPath, sourcePath }: SourceCheckout,
  worktreePath: string,
  revision: string,
) {
  const rev = (cwd: string, name: string) =>
    execFileSync(gitToolPath, ["rev-parse", "--verify", name], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: gitChildEnv(),
    }).trim();
  try {
    return (
      rev(worktreePath, "HEAD") === rev(sourcePath, `${revision}^{commit}`)
    );
  } catch {
    return false;
  }
}
