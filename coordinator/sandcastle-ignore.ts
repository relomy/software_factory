// Keeps Sandcastle's own output out of the target repository's git status.
//
// Sandcastle writes `.sandcastle/worktrees/` (and by default `.sandcastle/logs/`) inside the repository it runs
// against, and the factory reads `.sandcastle/.env` there. Its `init` command writes a `.sandcastle/.gitignore`
// for these, but the factory never runs `init`. Without it a leftover worktree shows as untracked, which marks
// the coordinator identity dirty, and a `git add -A` in the repository could stage logs or the `.env`.

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The first line makes the file ignore itself, so it never shows as untracked either.
type GitRunner = (cwd: string, ...args: string[]) => string;

const CONTENTS = ".gitignore\n.env\nlogs/\nworktrees/\n";

// -> { outcome: "created" | "present" | "present-incomplete" }
// Host-side, before the first sandbox or worktree of a repository. Never overwrites an existing file: when one
// exists but does not ignore `.sandcastle/worktrees/`, it is left alone and the gap is warned about on stderr.
// `git` is `(cwd, ...args) => trimmed stdout`, throwing (with the exit `status`) on a non-zero exit.
export async function ensureSandcastleIgnore({
  repositoryPath,
  git,
}: {
  repositoryPath: string;
  git: GitRunner;
}) {
  const file = join(repositoryPath, ".sandcastle", ".gitignore");
  if (!existsSync(file)) {
    await mkdir(join(repositoryPath, ".sandcastle"), { recursive: true });
    try {
      // `wx`: if the file appeared meanwhile, it is not ours to overwrite.
      await writeFile(file, CONTENTS, { flag: "wx" });
      return { outcome: "created" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  if (worktreesIgnored(repositoryPath, git)) return { outcome: "present" };
  const outcome = { outcome: "present-incomplete" };
  console.error(describeSandcastleIgnore(outcome));
  return outcome;
}

// `git check-ignore -q` exits 1 for "not ignored"; any other failure is a real error.
function worktreesIgnored(repositoryPath: string, git: GitRunner) {
  try {
    git(repositoryPath, "check-ignore", "-q", ".sandcastle/worktrees/");
    return true;
  } catch (error) {
    if ((error as { status?: number })?.status === 1) return false;
    throw error;
  }
}

const LINES: Record<string, (result: { outcome?: string }) => string> = {
  created: () =>
    "Sandcastle ignore: created .sandcastle/.gitignore (ignores itself, .env, logs/ and worktrees/)",
  present: () =>
    "Sandcastle ignore: .sandcastle/.gitignore already ignores .sandcastle/worktrees/",
  "present-incomplete": () =>
    "Sandcastle ignore INCOMPLETE: .sandcastle/worktrees/ is not ignored by the repository's existing .sandcastle/.gitignore (left unchanged), so Sandcastle worktrees show as untracked and the coordinator identity reads dirty",
  "not-run": () =>
    "Sandcastle ignore: not checked, the Sandcastle sandbox never opened in this run",
};

// One line for the run summary and report.
export function describeSandcastleIgnore(result: { outcome?: string }) {
  return LINES[result.outcome as string]!(result);
}
