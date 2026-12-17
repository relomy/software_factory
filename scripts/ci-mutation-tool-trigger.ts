// Decides whether CI runs `npm run test:mutation-tool` (docs/ci.md): only when the change
// touches the mutation tool, its Stryker configuration or Stryker's lines in a lockfile.
// Prints `true` or `false` on stdout and the reason on stderr. A base that cannot be compared
// runs the tests: a skipped check must never come from a failed comparison.
import { hostGit } from "../coordinator/host-git.ts";

const LOCKFILES = ["pnpm-lock.yaml", "coordinator/pnpm-lock.yaml"];

// `scripts/mutation*` is the tool, its split folder and its tests; the test-support file is
// their fixture. The wrapper builds Stryker's configuration in scripts/mutation/run.ts; a
// configuration file at the root would count too.
export function touchesMutationTool(path: string): boolean {
  return (
    path.startsWith("scripts/mutation") ||
    path.startsWith("scripts/test-support/mutation") ||
    /^\.?stryker(\.conf(ig)?)?\.([cm]?[jt]s|json)$/.test(path)
  );
}

// The text of every `@stryker-mutator/*` entry in a pnpm lockfile (importer, package and
// snapshot), with the lines under it, so a changed version or dependency line of Stryker
// shows. Other packages' own entries are not read. Parsed by indentation, with no YAML library.
export function strykerEntries(lockfile: string): string[] {
  const lines = lockfile.split("\n");
  const entries: string[] = [];
  const ancestors: { indent: number; key: string }[] = [];
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    const indent = line.length - line.trimStart().length;
    while (ancestors.length > 0 && ancestors.at(-1)!.indent >= indent)
      ancestors.pop();
    const key = line.trim();
    if (key.replace(/^'/, "").startsWith("@stryker-mutator/")) {
      const body = [line];
      for (const next of lines.slice(index + 1)) {
        if (
          next.trim() === "" ||
          next.length - next.trimStart().length <= indent
        )
          break;
        body.push(next);
      }
      entries.push([...ancestors.map((a) => a.key), ...body].join("\n"));
    }
    ancestors.push({ indent, key });
  });
  return entries;
}

function lockfileAt(cwd: string, commit: string, path: string): string {
  try {
    return hostGit(cwd, "show", `${commit}:${path}`);
  } catch {
    return "";
  }
}

export function mutationToolChanged({
  cwd,
  base,
  head = "HEAD",
}: {
  cwd: string;
  base: string;
  head?: string;
}): { run: boolean; reason: string } {
  let mergeBase: string;
  let changed: string[];
  try {
    // A pull request is its own commits since the base, not whatever the base gained since.
    mergeBase = hostGit(cwd, "merge-base", base, head);
    changed = hostGit(
      cwd,
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      mergeBase,
      head,
    )
      .split("\0")
      .filter(Boolean);
  } catch {
    return {
      run: true,
      reason: `cannot compare ${base} with ${head}; running the mutation tool's tests`,
    };
  }
  const touched = changed.find(touchesMutationTool);
  if (touched !== undefined) return { run: true, reason: `${touched} changed` };
  for (const lockfile of LOCKFILES.filter((path) => changed.includes(path))) {
    const before = strykerEntries(lockfileAt(cwd, mergeBase, lockfile)).sort();
    const after = strykerEntries(lockfileAt(cwd, head, lockfile)).sort();
    if (JSON.stringify(before) !== JSON.stringify(after))
      return { run: true, reason: `${lockfile} changed Stryker's entries` };
  }
  return {
    run: false,
    reason: changed.some((path) => LOCKFILES.includes(path))
      ? "a lockfile changed but no Stryker entry did; no mutation tool file changed"
      : "no mutation tool file changed",
  };
}

if (import.meta.main) {
  const [base, head, ...extra] = process.argv.slice(2);
  if (base === undefined || extra.length > 0) {
    console.error(
      "usage: node scripts/ci-mutation-tool-trigger.ts <base> [head]",
    );
    process.exitCode = 2;
  } else {
    const { run, reason } = mutationToolChanged({
      cwd: process.cwd(),
      base,
      head,
    });
    console.error(reason);
    console.log(String(run));
  }
}
