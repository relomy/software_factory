// The model phase of `update-branch`: a merge conflict resolved by the `conflict` phase of the Sandcastle runner.
// The merge worktree is mid-merge, so the model never sees it. It works in the runner's clean worktree at a throwaway
// snapshot commit that holds the conflicted files with their markers; afterwards the files it changed are copied into
// the merge worktree, where the run's guards and the commit are unchanged (`update-branch.ts`).
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { closeExecution } from "./execution-cleanup.ts";
import type { ConflictAnswer, ConflictRequest } from "./update-branch.ts";
import type { Git } from "./update-branch/merge-git.ts";

/** The runner of one conflict phase, as the adapter reads it: `sandbox.worktreePath` is the worktree the model edited. */
export interface ConflictRunner {
  run(phase: string, context: ConflictPhaseContext): Promise<unknown>;
  close?(options?: { discard?: boolean }): unknown;
  sweepLeftovers?(): Promise<unknown>;
  sandbox?: { worktreePath: string };
}

/** What the phase is run with: the snapshot as its head, and the conflict its prompt describes (`prompts.ts`). */
export interface ConflictPhaseContext {
  head: string;
  currentHead: string;
  observation: undefined;
  recordSourceGitNotes: () => void;
  signal?: AbortSignal;
  conflict: {
    title: string;
    description: string;
    baseBranch: string;
    branch: string;
    files: string[];
    history: { pullRequest: string; base: string };
  };
}

// The runner takes every task with a request and checks only that it is there. The model's real input, the pull
// request's title and description, reaches it as prompt arguments only; this text carries none of it.
const CONFLICT_REQUEST = "Resolve the merge conflict of a pull request.";

const nulSeparated = (text: string) => text.split("\0").filter(Boolean);

/** What the model changed in its worktree relative to the snapshot: the paths to write and the paths it removed. */
function modelChanges(git: Git, tree: string, snapshot: string) {
  const written = new Set<string>();
  const removed = new Set<string>();
  const entries = nulSeparated(
    git(tree, "diff", "--name-status", "-z", "--no-renames", snapshot),
  );
  for (let index = 0; index + 1 < entries.length; index += 2)
    (entries[index] === "D" ? removed : written).add(entries[index + 1]!);
  for (const path of nulSeparated(
    git(tree, "ls-files", "-z", "--others", "--exclude-standard"),
  ))
    written.add(path);
  return { written, removed };
}

// Whether `path` stays inside `root` once the directories along it are resolved, links included. The directories the
// copy has yet to make are plain names (no `..`), so the nearest one that exists decides. A dangling link exists (its
// `lstat` succeeds) and cannot be resolved, so it is refused rather than climbed past.
function insideRoot(root: string, path: string) {
  let directory = dirname(path);
  while (!lexists(directory)) directory = dirname(directory);
  let real: string;
  try {
    real = realpathSync(directory);
  } catch {
    return false;
  }
  return real === root || real.startsWith(`${root}${sep}`);
}

function lexists(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// What the merge worktree holds at `path`: a link is never written through, and a directory is not a file to replace.
function holdsOtherThanFile(path: string) {
  try {
    return !lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Copies what the model changed into the merge worktree, so the run's guards see it as they would see an edit made
 * there. Throws for anything that is not a plain file edit: the guards cannot judge a link or an escaping path. */
function carryEdits(git: Git, request: ConflictRequest, modelTree: string) {
  const { written, removed } = modelChanges(git, modelTree, request.snapshot);
  const root = realpathSync(request.worktree);
  for (const file of removed)
    if (request.files.includes(file))
      throw new Error(`the model deleted the conflicted file ${file}`);
  for (const file of [...written, ...removed]) {
    if (isAbsolute(file) || file.split("/").includes(".."))
      throw new Error(
        `the model changed a path outside the repository: ${file}`,
      );
    const target = join(request.worktree, file);
    if (removed.has(file)) {
      if (insideRoot(root, target)) rmSync(target, { force: true });
      continue;
    }
    const source = join(modelTree, file);
    if (!lstatSync(source).isFile())
      throw new Error(`the model left something other than a file at ${file}`);
    if (!insideRoot(root, target))
      throw new Error(
        `the model changed a path outside the repository: ${file}`,
      );
    if (holdsOtherThanFile(target))
      throw new Error(
        `the model replaced something other than a file at ${file}`,
      );
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

/**
 * The `resolveConflict` dependency of `runUpdateBranch`: runs the `conflict` phase on the request's snapshot and
 * carries the model's edits into the merge worktree. A phase that fails (an invalid result after the runner's resume, a
 * deadline, an abort, a sandbox error) throws, and the run ends `needs-human` with the cause.
 * `createRunner` opens the runner for a task whose starting head is the snapshot, on the branch it is given; `baseTip` is
 * where the target's commands come from.
 */
export function conflictResolver({
  git,
  createRunner,
  deadlineMinutes,
}: {
  git: Git;
  createRunner(
    task: { id: string; request: string; input: { head: string } },
    branch: string,
    baseTip: string,
  ): Promise<ConflictRunner>;
  deadlineMinutes?: number;
}) {
  return async (request: ConflictRequest): Promise<ConflictAnswer> => {
    const id = `${request.runId}-conflict`;
    const runner = await createRunner(
      { id, request: CONFLICT_REQUEST, input: { head: request.snapshot } },
      `factory/${id}`,
      request.baseTip,
    );
    // The phase stops at its own deadline and when the run is stopped from outside.
    const stops = [
      ...(request.signal ? [request.signal] : []),
      ...(deadlineMinutes
        ? [AbortSignal.timeout(deadlineMinutes * 60_000)]
        : []),
    ];
    try {
      const result = (await runner.run("conflict", {
        head: request.snapshot,
        currentHead: request.snapshot,
        observation: undefined,
        recordSourceGitNotes: () => undefined,
        ...(stops.length ? { signal: AbortSignal.any(stops) } : {}),
        conflict: {
          title: request.title,
          description: request.body,
          baseBranch: request.baseBranch,
          branch: request.branch,
          files: request.files,
          history: request.history,
        },
      })) as { result?: string; file?: string; question?: string };
      if (result.result === "needs-human")
        return {
          result: "needs-human",
          file: result.file ?? request.files[0] ?? "",
          question: result.question ?? "",
        };
      if (result.result !== "resolved")
        throw new Error(`the conflict phase returned ${String(result.result)}`);
      const tree = runner.sandbox?.worktreePath;
      if (!tree) throw new Error("the conflict phase left no worktree to read");
      carryEdits(git, request, tree);
      return { result: "resolved" };
    } finally {
      await closeExecution(runner, { discard: true }).catch(() => undefined);
    }
  };
}
