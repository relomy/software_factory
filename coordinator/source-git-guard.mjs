import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const PREVIEW_LINES = 10;

// Protects the source checkout's git data from a model phase, in two layers that need no cooperation from the model.
// Prevention: `readOnlyMounts` are for the sandbox provider's native `mounts`, so the model cannot write the source
// `HEAD`, `packed-refs` or `description`. Detection: `around(work)` snapshots every ref plus `HEAD` and `packed-refs`
// on the host before and after `work`, and throws `sourceGitChanges` for anything but the task branch ref. Refs can
// not be made read-only (the task branch lives under refs/heads), so detection is what covers them. No auto-restore.
// `git(args)` runs git in the source repository; the caller owns that dependency.
export async function openSourceGitGuard({ git, taskBranch }) {
  const gitDir = await git(["rev-parse", "--absolute-git-dir"]);
  const commonDir = await git([
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const taskRef = `refs/heads/${taskBranch}`;

  const snapshot = async () => ({
    head: await readOrNull(join(gitDir, "HEAD")),
    packedRefs: await readOrNull(join(commonDir, "packed-refs")),
    ...(await readRefs(git)),
  });

  return {
    readOnlyMounts: (
      await existing([
        join(gitDir, "HEAD"),
        join(commonDir, "packed-refs"),
        join(commonDir, "description"),
      ])
    ).map((path) => ({ hostPath: path, sandboxPath: path, readonly: true })),

    async around(work) {
      const before = await snapshot();
      let outcome;
      try {
        outcome = { value: await work() };
      } catch (error) {
        outcome = { error };
      }
      const changes = diffSnapshots(before, await snapshot(), taskRef);
      if (changes.length > 0) {
        throw Object.assign(
          new Error(
            `The model phase changed the source repository's git data (${changes.length} change${changes.length === 1 ? "" : "s"}); nothing was restored`,
            outcome.error ? { cause: outcome.error } : undefined
          ),
          { sourceGitChanges: changes }
        );
      }
      if (outcome.error) throw outcome.error;
      return outcome.value;
    },
  };
}

// Sandcastle rejects a mount whose host path is missing; a file that appears later is left to detection.
async function existing(paths) {
  const found = [];
  for (const path of paths)
    if ((await stat(path).catch(() => null))?.isFile()) found.push(path);
  return found;
}

async function readOrNull(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// A corrupted ref store (a junk packed-refs line) makes git itself fail; that is a finding, not a crash.
async function readRefs(git) {
  try {
    const output = await git([
      "for-each-ref",
      "--format=%(refname) %(objectname)",
    ]);
    return {
      refs: Object.fromEntries(
        output
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(" "))
      ),
    };
  } catch (error) {
    const text = String(error?.stderr ?? error?.message ?? error).trim();
    return { refsError: text.split("\n")[0] };
  }
}

function diffSnapshots(before, after, taskRef) {
  const changes = [];
  if (before.refsError || after.refsError) {
    if (before.refsError !== after.refsError)
      changes.push(
        `refs: unreadable ${after.refsError ? `after the phase (${after.refsError})` : "before the phase, readable after"}`
      );
  } else changes.push(...diffRefs(before.refs, after.refs, taskRef));
  if (before.head !== after.head)
    changes.push(
      `HEAD: ${JSON.stringify(before.head?.trim() ?? null)} -> ${JSON.stringify(after.head?.trim() ?? null)}`
    );
  if (before.packedRefs !== after.packedRefs)
    changes.push(...describePackedRefs(before.packedRefs, after.packedRefs));
  return changes;
}

function diffRefs(beforeRefs, afterRefs, taskRef) {
  const changes = [];
  const names = new Set([
    ...Object.keys(beforeRefs),
    ...Object.keys(afterRefs),
  ]);
  for (const name of [...names].sort()) {
    if (name === taskRef) continue;
    const old = beforeRefs[name];
    const now = afterRefs[name];
    if (old === now) continue;
    if (old === undefined) changes.push(`${name}: created at ${now}`);
    else if (now === undefined) changes.push(`${name}: deleted (was ${old})`);
    else changes.push(`${name}: ${old} -> ${now}`);
  }
  return changes;
}

function describePackedRefs(before, after) {
  if (before === null) return ["packed-refs: created", ...lineDiff("", after)];
  if (after === null) return ["packed-refs: deleted"];
  return ["packed-refs: changed", ...lineDiff(before, after)];
}

function lineDiff(before, after) {
  const lines = (text) => text.split("\n").filter(Boolean);
  const old = new Set(lines(before));
  const now = new Set(lines(after));
  const diff = [
    ...lines(before)
      .filter((line) => !now.has(line))
      .map((line) => `- ${line}`),
    ...lines(after)
      .filter((line) => !old.has(line))
      .map((line) => `+ ${line}`),
  ].map((line) => `packed-refs: ${line}`);
  return diff.length > PREVIEW_LINES
    ? [
        ...diff.slice(0, PREVIEW_LINES),
        `packed-refs: ... ${diff.length - PREVIEW_LINES} more lines`,
      ]
    : diff;
}
