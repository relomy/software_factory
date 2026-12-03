// What the task workspace does on the host to the source checkout it opens from: make it ignore Sandcastle's own
// output, give a new task worktree the repository's hooks, and remove a throwaway worktree with its branch. Private to
// `coordinator/sandcastle-runner.ts`; only the task workspace calls it.
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../git-env.mjs";
import {
  describeSandboxHooks,
  provisionSandboxHooks,
} from "../sandbox-hooks.mjs";
import { ensureSandcastleIgnore } from "../sandcastle-ignore.mjs";

// The source checkout and the git the workspace runs on it.
export interface SourceCheckout {
  gitToolPath: string;
  sourcePath: string;
}
// Where an outcome is recorded: the private diagnostics, then the engine.
export interface OutcomeRecording {
  task: { id: string };
  runId: string | undefined;
  writeDiagnostic: (name: string, contents: string) => Promise<void>;
}
type Outcome = ((outcome: unknown) => unknown) | undefined;

// Records whether the source checkout ignores Sandcastle's own output (see sandcastle-ignore.mjs).
export async function prepareSandcastleIgnore(
  { gitToolPath, sourcePath }: SourceCheckout,
  { task, runId, writeDiagnostic }: OutcomeRecording,
  recordSandcastleIgnore: Outcome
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
  await writeDiagnostic(
    `${task.id}-sandcastle-ignore-run-${runId ?? "untracked"}.json`,
    `${JSON.stringify({ taskId: task.id, ...outcome }, null, 2)}\n`
  );
  await recordSandcastleIgnore?.(outcome);
}

// The outcome goes to the diagnostics and the engine, so a model commit without the repository's hooks is never silent.
export async function prepareSandboxHooks(
  { gitToolPath, sourcePath }: SourceCheckout,
  { task, runId, writeDiagnostic }: OutcomeRecording,
  worktreePath: string,
  recordSandboxHooks: Outcome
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
  await writeDiagnostic(
    `${task.id}-sandbox-hooks-run-${runId ?? "untracked"}.json`,
    `${JSON.stringify({ taskId: task.id, ...outcome }, null, 2)}\n`
  );
  // Also on stderr, so an operator watching the run sees commits ran without hooks before the report is read.
  if (outcome.outcome === "unavailable")
    console.error(describeSandboxHooks(outcome));
  await recordSandboxHooks?.(outcome);
}

// Host-side removal of a throwaway worktree and its branch, each step tolerating "already gone", so the source
// checkout's refs end as they began.
export function discardWorktree(
  { gitToolPath, sourcePath }: SourceCheckout,
  { worktreePath, branch }: { worktreePath: string; branch: string }
) {
  const git = (args: string[]) => {
    try {
      execFileSync(gitToolPath, args, {
        cwd: sourcePath,
        stdio: "ignore",
        env: gitChildEnv(),
      });
    } catch {
      // Already removed by Sandcastle: nothing to do.
    }
  };
  if (worktreePath) git(["worktree", "remove", "--force", worktreePath]);
  git(["worktree", "prune"]);
  git(["branch", "-D", branch]);
}
