import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isMissing } from "./missing-file.ts";

// Protects the source checkout's git data from a sandboxed phase (model or checks), in two layers that need no
// cooperation from the model. Prevention: `readOnlyMounts` are for the sandbox provider's native `mounts`, so the
// sandbox cannot write the source `HEAD`, `packed-refs` or `description`; `sandboxEnv` turns automatic gc off in the
// sandbox only (gc would repack refs behind the guard's back; the operator's own git is unaffected). Detection:
// `around(work)` snapshots every ref plus `HEAD` and the parsed `packed-refs` on the host before and after `work`,
// and throws `sourceGitChanges` for anything but the task branch ref and the review's base branch ref (`<task branch>-before`). Refs under `refs/remotes/` are different: a
// `git fetch` legitimately moves them, so they never fail the run and go to `onInformational(lines)` instead.
// Refs can not be made read-only (the task branch lives under refs/heads), so detection is what covers them.
// No auto-restore. `git(args)` runs git in the source repository; the caller owns that dependency.
const REMOTES = "refs/remotes/";
// The refs the factory itself moves: the task branch, and the review's base branch beside it, which the review sandbox
// creates, serves and removes (and clears of an earlier review's leftover).
const owned = (name: string, taskRef: string) =>
  name === taskRef || name === `${taskRef}-before`;

// A parsed `packed-refs`: `raw` is the file text, `refs` maps a name to its line text, `error` is the first line git would reject.
interface PackedRefs {
  raw: string | null;
  refs: Record<string, string>;
  error?: string;
}

// The source repository's refs and `HEAD` at one moment. `refs` or `refsError` is set, never both.
interface Snapshot {
  head: string | null;
  packed: PackedRefs;
  refs?: Record<string, string>;
  refsError?: string;
}

// `git(args)` runs git in the source repository and gives its trimmed output.
type RunGit = (args: string[]) => string | Promise<string>;

// What a failed git call or file read carries.
interface GitFailure {
  code?: string;
  stderr?: unknown;
  message?: unknown;
}

export function sourceGitChangesFrom(error: unknown) {
  const changes = (error as { sourceGitChanges?: unknown } | null | undefined)
    ?.sourceGitChanges;
  return Array.isArray(changes) ? changes : undefined;
}

export async function openSourceGitGuard({
  git,
  taskBranch,
}: {
  git: RunGit;
  taskBranch: string;
}) {
  const gitDir = await git(["rev-parse", "--absolute-git-dir"]);
  const commonDir = await git([
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const taskRef = `refs/heads/${taskBranch}`;

  const snapshot = async (): Promise<Snapshot> => ({
    head: await readOrNull(join(gitDir, "HEAD")),
    packed: parsePackedRefs(await readOrNull(join(commonDir, "packed-refs"))),
    ...(await readRefs(git)),
  });

  return {
    sandboxEnv: {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
      GIT_CONFIG_KEY_1: "maintenance.auto",
      GIT_CONFIG_VALUE_1: "false",
    },

    readOnlyMounts: (
      await existing([
        join(gitDir, "HEAD"),
        join(commonDir, "packed-refs"),
        join(commonDir, "description"),
      ])
    ).map((path) => ({ hostPath: path, sandboxPath: path, readonly: true })),

    async around<Result>(
      work: () => Promise<Result>,
      {
        onInformational,
      }: { onInformational?: (lines: string[]) => unknown } = {},
    ) {
      const before = await snapshot();
      let outcome: { value?: Result; error?: unknown };
      try {
        outcome = { value: await work() };
      } catch (error) {
        outcome = { error };
      }
      const { changes, informational } = diffSnapshots(
        before,
        await snapshot(),
        taskRef,
      );
      if (informational.length > 0) await onInformational?.(informational);
      if (changes.length > 0) {
        throw Object.assign(
          new Error(
            `A sandboxed phase changed the source repository's git data (${changes.length} change${changes.length === 1 ? "" : "s"}); nothing was restored. ${describeChanges(changes)}`,
            outcome.error ? { cause: outcome.error } : undefined,
          ),
          { sourceGitChanges: changes },
        );
      }
      if (outcome.error) throw outcome.error;
      return outcome.value as Result;
    },
  };
}

const NAMED_SUBJECTS = 3;
const SUBJECT_LIMIT = 80;
const BRANCH_HINT =
  "A new branch usually comes from a branch name in the issue text.";

// Names the first few changed refs, so the operator need not open the saved record; a ref name holds no ": ".
function describeChanges(changes: string[]) {
  const subjects = [
    ...new Set(
      changes.map((change) => {
        const end = change.indexOf(": ");
        return end === -1 ? change : change.slice(0, end);
      }),
    ),
  ];
  const named = subjects
    .slice(0, NAMED_SUBJECTS)
    .map((subject) =>
      subject.length > SUBJECT_LIMIT
        ? `${subject.slice(0, SUBJECT_LIMIT - 1)}…`
        : subject,
    );
  const more = subjects.length - named.length;
  const created = changes.some((change) =>
    /^refs\/heads\/[^ ]+: created at /u.test(change),
  );
  return `Changed: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}${created ? `. ${BRANCH_HINT}` : ""}`;
}

// Sandcastle rejects a mount whose host path is missing; a file that appears later is left to detection.
async function existing(paths: string[]) {
  const found: string[] = [];
  for (const path of paths)
    if ((await stat(path).catch(() => null))?.isFile()) found.push(path);
  return found;
}

async function readOrNull(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

// A corrupted ref store (a junk packed-refs line) makes git itself fail; that is a finding, not a crash.
async function readRefs(
  git: RunGit,
): Promise<{ refs?: Record<string, string>; refsError?: string }> {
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
          .map((line) => line.split(" ") as [string, string]),
      ),
    };
  } catch (error) {
    const text = String(
      (error as GitFailure)?.stderr ?? (error as GitFailure)?.message ?? error,
    ).trim();
    return { refsError: text.split("\n")[0] };
  }
}

// Reads packed-refs into `{ refs, error }`; `refs` maps a name to its line text (peeled lines included), so two
// parses compare as ref sets, not bytes. Anything git would reject is an `error`, which is always a finding.
function parsePackedRefs(raw: string | null): PackedRefs {
  if (raw === null) return { raw, refs: {} };
  const refs: Record<string, string> = {};
  let last: string | undefined;
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const [index, line] of lines.entries()) {
    if (index === 0 && /^# pack-refs with:/u.test(line)) continue;
    const entry = /^[0-9a-f]{40,64} (refs\/\S+)$/u.exec(line);
    if (entry) {
      last = entry[1]!;
      refs[last] = line;
    } else if (/^\^[0-9a-f]{40,64}$/u.test(line) && last)
      refs[last] += `\n${line}`;
    else return { raw, refs, error: line };
  }
  return { raw, refs };
}

function diffSnapshots(before: Snapshot, after: Snapshot, taskRef: string) {
  const changes: string[] = [];
  const informational: string[] = [];
  if (before.refsError || after.refsError) {
    if (before.refsError !== after.refsError)
      changes.push(
        `refs: unreadable ${after.refsError ? `after the phase (${after.refsError})` : "before the phase, readable after"}`,
      );
  } else
    for (const line of diffRefs(before.refs!, after.refs!, taskRef))
      (line.startsWith(REMOTES) ? informational : changes).push(line);
  if (before.head !== after.head)
    changes.push(
      `HEAD: ${JSON.stringify(before.head?.trim() ?? null)} -> ${JSON.stringify(after.head?.trim() ?? null)}`,
    );
  changes.push(...diffPackedRefs(before.packed, after.packed, taskRef));
  return { changes, informational };
}

function diffRefs(
  beforeRefs: Record<string, string>,
  afterRefs: Record<string, string>,
  taskRef: string,
) {
  const changes: string[] = [];
  const names = new Set([
    ...Object.keys(beforeRefs),
    ...Object.keys(afterRefs),
  ]);
  for (const name of [...names].sort()) {
    if (owned(name, taskRef)) continue;
    const old = beforeRefs[name];
    const now = afterRefs[name];
    if (old === now) continue;
    if (old === undefined) changes.push(`${name}: created at ${now}`);
    else if (now === undefined) changes.push(`${name}: deleted (was ${old})`);
    else changes.push(`${name}: ${old} -> ${now}`);
  }
  return changes;
}

// Only the parsed ref set matters: a rewrite that differs in `refs/remotes/` lines (or the header) alone is
// informational, and the loose-or-packed ref comparison above already reports those refs.
function diffPackedRefs(
  before: PackedRefs,
  after: PackedRefs,
  taskRef: string,
) {
  if (after.error && after.raw !== before.raw)
    return [`packed-refs: unparseable line: ${after.error}`];
  if (before.error && !after.error)
    return ["packed-refs: unparseable before the phase, readable after"];
  const guarded = (refs: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(refs).filter(
        ([name]) => !owned(name, taskRef) && !name.startsWith(REMOTES),
      ),
    );
  const old = guarded(before.refs);
  const now = guarded(after.refs);
  const diff: string[] = [];
  for (const name of Object.keys(old))
    if (old[name] !== now[name]) diff.push(`- ${old[name]}`);
  for (const name of Object.keys(now))
    if (old[name] !== now[name]) diff.push(`+ ${now[name]}`);
  return diff
    .flatMap((entry) =>
      entry.split("\n").map((line, i) => (i ? `  ${line}` : line)),
    )
    .map((line) => `packed-refs: ${line}`);
}
