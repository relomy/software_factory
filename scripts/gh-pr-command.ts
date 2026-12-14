// Finds `gh pr create`, `gh pr edit` and `gh pr merge` in a shell command line
// and reports where each one's pull request body comes from. The Claude Code
// hook `pr-reference-hook.ts` (#602) uses it.
//
// This is a reader for the commands an agent writes, not a shell. It follows
// quotes, `&&`, `||`, `;`, `|`, newlines, `cd`, and here-documents (including
// the `"$(cat <<'EOF' ... EOF)"` form). It does not expand variables or run
// command substitutions: a body it cannot read is reported as `unknown`.
import { basename, resolve } from "node:path";
import { tokenize, type Segment, type Word } from "./shell-words.ts";

export type BodySource =
  | { kind: "text"; text: string }
  | { kind: "file"; path: string }
  | { kind: "unknown"; reason: string };

export interface GhPrCommand {
  action: "create" | "edit" | "merge";
  // `owner/name` from `-R`/`--repo` or a pull request URL; otherwise the
  // repository of `directory`.
  repo?: string;
  // The pull request named on `edit` or `merge`: number, URL or branch.
  target?: string;
  // The bodies `create` and `edit` set. Empty for `merge`, and for a command
  // with no body flag (`--fill`, `--title`), which has nothing to check.
  bodies: BodySource[];
  // The working directory after any `cd` earlier in the command line.
  directory: string;
}

// Flags that take a value, by the `gh pr` subcommand they belong to.
const VALUE_SHORT = {
  create: "bFtBHalmprRT",
  edit: "bFtBalmprRT",
  merge: "bFtAR",
} as const;
const VALUE_LONG = new Set([
  "body",
  "body-file",
  "title",
  "base",
  "head",
  "assignee",
  "label",
  "milestone",
  "project",
  "reviewer",
  "repo",
  "template",
  "add-assignee",
  "add-label",
  "add-project",
  "add-reviewer",
  "remove-assignee",
  "remove-label",
  "remove-project",
  "remove-reviewer",
  "subject",
  "author-email",
  "match-head-commit",
]);

const SHORT_ALIAS: Record<string, string> = {
  b: "body",
  F: "body-file",
  R: "repo",
};

const PULL_REQUEST_URL = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/;

function describeBody(
  flag: "body" | "body-file",
  value: Word,
  directory: string,
  stdin: string | undefined,
): BodySource {
  if (value.dynamic)
    return {
      kind: "unknown",
      reason: `--${flag} takes a value the shell expands`,
    };
  if (flag === "body") return { kind: "text", text: value.text };
  if (value.text !== "-")
    return { kind: "file", path: resolve(directory, value.text) };
  return stdin === undefined
    ? { kind: "unknown", reason: "--body-file - reads piped input" }
    : { kind: "text", text: stdin };
}

function parseFlags(
  action: GhPrCommand["action"],
  args: Word[],
  segment: Segment,
  directory: string,
  repo: string | undefined,
): Omit<GhPrCommand, "directory"> | undefined {
  const bodies: BodySource[] = [];
  let target: string | undefined;
  let disableAuto = false;
  let index = 0;
  while (index < args.length) {
    const word = args[index] as Word;
    index += 1;
    let name: string;
    let value: Word | undefined;
    let takesValue = false;
    const long = /^--([A-Za-z][\w-]*)(?:=([\s\S]*))?$/.exec(word.text);
    const short = /^-([A-Za-z])([\s\S]*)$/.exec(word.text);
    if (long) {
      name = long[1] as string;
      takesValue = VALUE_LONG.has(name);
      if (long[2] !== undefined)
        value = { text: long[2], dynamic: word.dynamic };
    } else if (short) {
      const letter = short[1] as string;
      name = SHORT_ALIAS[letter] ?? letter;
      takesValue = VALUE_SHORT[action].includes(letter);
      if (takesValue && short[2])
        value = { text: short[2], dynamic: word.dynamic };
    } else {
      if (target === undefined && action !== "create") target = word.text;
      continue;
    }
    if (name === "disable-auto") disableAuto = true;
    if (value === undefined && takesValue) {
      value = args[index];
      index += 1;
    }
    if (value === undefined) continue;
    if (name === "repo") repo = value.text;
    else if (action !== "merge" && (name === "body" || name === "body-file"))
      bodies.push(describeBody(name, value, directory, segment.stdin));
  }
  if (disableAuto) return undefined;
  const urlRepo =
    target === undefined ? undefined : PULL_REQUEST_URL.exec(target)?.[1];
  return { action, repo: repo ?? urlRepo, target, bodies };
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function parseGhPrCommands(command: string, cwd: string): GhPrCommand[] {
  const commands: GhPrCommand[] = [];
  let directory = cwd;
  for (const segment of tokenize(command)) {
    const words = segment.words.filter(
      (word, position, all) =>
        !(
          ASSIGNMENT.test(word.text) &&
          all
            .slice(0, position)
            .every((earlier) => ASSIGNMENT.test(earlier.text))
        ),
    );
    const [first, second] = words;
    if (first?.text === "cd" && second && !second.dynamic) {
      if (!/^(?:-|~.*)$/.test(second.text))
        directory = resolve(directory, second.text);
      continue;
    }
    if (!first || basename(first.text) !== "gh") continue;
    let repo: string | undefined;
    let position = 1;
    while (position < words.length && words[position]?.text !== "pr") {
      const flag = words[position]?.text ?? "";
      if (flag === "-R" || flag === "--repo") {
        repo = words[position + 1]?.text;
        position += 2;
      } else if (flag.startsWith("--repo=")) {
        repo = flag.slice("--repo=".length);
        position += 1;
      } else break;
    }
    const action = words[position + 1]?.text;
    if (
      words[position]?.text !== "pr" ||
      (action !== "create" && action !== "edit" && action !== "merge")
    )
      continue;
    const parsed = parseFlags(
      action,
      words.slice(position + 2),
      segment,
      directory,
      repo,
    );
    if (parsed) commands.push({ ...parsed, directory });
  }
  return commands;
}
