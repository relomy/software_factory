// The one rule for what counts as "the same command" in the command report, and which commands are slow.
//
// A command line is split with the tokenizer (quotes and here-documents are followed, so script text in a
// here-document is not a command). Commands joined by `|` are one pipeline, named by its first slow command, or else
// its first command: the rest only filter output. From each command, leading keywords, variable assignments,
// wrappers (`timeout`, `env`, `nohup`, ...) and redirections are removed. The name is then built only from known
// words, so that an argument's text is never printed:
//   - the program, when it is a known one or a script inside the repository, else `<other command>`;
//   - its subcommand or script (`npm run check`, `git diff`, `node scripts/run-unit-tests.mjs`);
//   - `<test>` for any number of test files, `<inline>` for code given on the command line or on standard input,
//     `<file>` for the other arguments of a quick command; a slow command's other arguments are dropped, except that
//     `<computed>` marks one the shell works out (`$(...)` or a variable);
//   - `sleep + ` before a quick command that waited ten seconds or more first;
//   - the few flags that change what the work is (`--test`, `--check`, `--filter`, `--noEmit`, `-i`, `-n`).
import { tokenize, type Segment } from "../shell-words.ts";

export type ChainKind =
  | "one real command"
  | "chain of quick commands"
  | "chain with one slow command"
  | "chain with two or more slow commands";

export interface CommandShape {
  kind: ChainKind;
  /** The command the time belongs to; a combination such as `npm run lint + npm test`; empty for a quick chain. */
  name: string;
  /** `name`, or for a quick chain the programs in it: what the token ranking calls the call. */
  tokenName: string;
  /** Every program run, for reading errors. */
  programs: Set<string>;
  /** A slow command's exit status does not reach the call's: it is piped, or something runs after it. */
  statusHidden: boolean;
}

const KNOWN = new Set(
  (
    "awk basename bash bun cargo cat cd chmod cmp comm cp curl cut date diff dirname dotnet du echo env eslint " +
    "export false fd file find gh git go gradle grep head jq kill ln ls make mkdir mktemp mv mypy node npm npx oxfmt " +
    "oxlint pgrep pkill playwright pnpm prettier printf ps pwd pyright pytest python python3 read realpath rg rm " +
    "rmdir rtk ruff sed seq set sh sleep sort stat tail tar tee test touch tr tree true tsc type uniq unset uv vite " +
    "vitest wait wc which xargs xcrun yarn yq zsh basedpyright sqlite3 open command source nl od xxd shasum md5 [ [["
  ).split(" "),
);

// Not a step of their own: they move, print or wait.
const QUIET = new Set(
  "cd echo export set unset pwd true false date printf sleep wait exit read [ [[ test type which".split(
    " ",
  ),
);
const SLOW_PROGRAMS = new Set(
  "npx vitest pytest tsc oxlint oxfmt eslint ruff playwright prettier mypy pyright basedpyright make cargo gradle".split(
    " ",
  ),
);
const SLOW_SUBCOMMANDS: Record<string, string[]> = {
  npm: ["run", "test", "ci", "install", "i", "exec"],
  pnpm: ["run", "test", "install", "i", "exec"],
  yarn: ["run", "test", "install", "exec"],
  dotnet: ["build", "test", "run", "restore", "format", "publish", "tool"],
  uv: ["run", "sync"],
  go: ["test", "build"],
};
const SHELLS = new Set(["sh", "bash", "zsh"]);
const INTERPRETERS = new Set(["node", "python", "python3", ...SHELLS]);
const KEPT_FLAGS = new Set([
  "--test",
  "--check",
  "--filter",
  "--noEmit",
  "-i",
  "-n",
]);
// Flags whose value is the next word, so the value is not read as a subcommand.
const VALUE_FLAGS = new Set(["-C", "-c", "--dir", "--prefix", "--repo", "-R"]);

const LEADING_KEYWORDS = new Set(
  "do then else elif ! { } time if while until".split(" "),
);
const WHOLE_KEYWORDS = new Set("for case done fi esac function".split(" "));
const WRAPPERS = new Set(
  "timeout gtimeout env nohup nice command exec stdbuf".split(" "),
);
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/u;
const TEST_FILE =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.cs$|(?:^|\/)test_[\w-]+\.py$|_test\.(?:py|go)$/u;
const SCRIPT_PATH =
  /^(?:\.\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:sh|ts|mjs|cjs|js|py)$/u;
const WORD = /^[A-Za-z][\w:.-]{0,39}$/u;

/** A path inside the checkout the command ran in, or unchanged. */
const relative = (path: string) =>
  path
    .replace(/^.*\/(?:repository|worktrees\/[^/]+(?:\/[^/]+)?)\//u, "")
    .replace(/^\.\//u, "");

/** The command without keywords, assignments, wrappers and redirections; empty when nothing runs. */
function commandWords(segment: Segment): string[] {
  const words: string[] = [];
  let skip = false;
  for (const { text } of segment.words) {
    if (skip) skip = false;
    else if (/^(?:\d*|&)[<>]/u.test(text))
      skip = /^(?:\d*|&)(?:>>?|<)$/u.test(text);
    else words.push(text);
  }
  if (WHOLE_KEYWORDS.has(words[0] ?? "")) return [];
  let start = 0;
  let wrapped = false;
  for (const word of words) {
    if (LEADING_KEYWORDS.has(word) || ASSIGNMENT.test(word)) start += 1;
    else if (WRAPPERS.has(word)) {
      start += 1;
      wrapped = true;
    } else if (wrapped && /^-|^\d+(?:\.\d+)?[smh]?$/u.test(word)) start += 1;
    else break;
  }
  return words.slice(start);
}

interface Step {
  name: string;
  program: string;
  slow: boolean;
  quiet: boolean;
  wait: boolean;
}

function programOf(word: string): string {
  const path = relative(word);
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (KNOWN.has(base)) return base;
  return !path.startsWith("/") && !path.includes("..") && SCRIPT_PATH.test(path)
    ? path
    : "<other command>";
}

/** The arguments that are not flags or a flag's value. */
function operands(args: string[]): string[] {
  const found: string[] = [];
  let skip = false;
  for (const arg of args) {
    if (skip) skip = false;
    else if (VALUE_FLAGS.has(arg)) skip = true;
    // An empty word is a variable or a substitution: it stands for something.
    else if (!arg.startsWith("-")) found.push(arg);
  }
  return found;
}

const safeWord = (word: string | undefined) =>
  word !== undefined && WORD.test(word) ? word : undefined;

/** The words that name what `program` was asked to do, and the operands left over. */
function subject(program: string, args: string[]): [string[], string[]] {
  const rest = operands(args);
  if (INTERPRETERS.has(program)) return interpreted(program, args, rest);
  const depth =
    program === "gh" ||
    (program === "npm" && rest[0] === "run") ||
    (program === "pnpm" && rest[0] === "run") ||
    (program === "uv" && rest[0] === "run")
      ? 2
      : [
            "npm",
            "pnpm",
            "yarn",
            "git",
            "dotnet",
            "go",
            "cargo",
            "make",
            "npx",
            "uv",
            "rtk",
            "xcrun",
          ].includes(program)
        ? 1
        : 0;
  const named = rest.slice(0, depth).map((word) => safeWord(word) ?? "<name>");
  return [named, rest.slice(depth)];
}

function interpreted(
  program: string,
  args: string[],
  rest: string[],
): [string[], string[]] {
  if (args.includes("--test")) return [["--test"], rest];
  const module = args.indexOf("-m");
  if (program.startsWith("python") && module >= 0)
    return [["-m", safeWord(args[module + 1]) ?? "<name>"], rest.slice(1)];
  const inline = args.some((arg) =>
    /^-(?:[a-z]*c|e|p|-eval|-print)$/u.test(arg),
  );
  const [script, ...others] = rest;
  if (inline || script === undefined || script === "-")
    return [["<inline>"], []];
  const path = relative(script);
  return [
    [!path.startsWith("/") && SCRIPT_PATH.test(path) ? path : "<script>"],
    others,
  ];
}

function isSlow(program: string, named: string[]): boolean {
  if (SLOW_PROGRAMS.has(program)) return true;
  if (program.endsWith(".sh")) return true;
  if (SHELLS.has(program)) return named[0]?.endsWith(".sh") === true;
  if (program === "node")
    return (
      named[0] === "--test" ||
      /^(?:scripts|node_modules)\//u.test(named[0] ?? "")
    );
  if (program.startsWith("python"))
    return ["pytest", "unittest", "mypy"].includes(named[1] ?? "");
  return SLOW_SUBCOMMANDS[program]?.includes(named[0] ?? "") === true;
}

function stepOf(words: string[]): Step {
  const [first = "", ...args] = words;
  const program = programOf(first);
  const [named, rest] = subject(program, args);
  const slow = isSlow(program, named);
  const flags = [...new Set(args.filter((arg) => KEPT_FLAGS.has(arg)))].filter(
    (flag) => !named.includes(flag),
  );
  const tail = rest.some((word) => TEST_FILE.test(word))
    ? ["<test>"]
    : slow
      ? rest.includes("")
        ? ["<computed>"]
        : []
      : rest.length && program !== "echo"
        ? ["<file>"]
        : [];
  return {
    name: [program, ...named, ...flags, ...tail].join(" "),
    program,
    slow,
    quiet: QUIET.has(program),
    wait: program === "sleep" && Number.parseInt(args[0] ?? "", 10) >= 10,
  };
}

interface Pipeline {
  step: Step;
  /** The named command is not the last of the pipeline, so its exit status is lost. */
  piped: boolean;
  after: string;
}

function pipelines(segments: Segment[]) {
  const found: Pipeline[] = [];
  const programs = new Set<string>();
  let stages: Step[] = [];
  let pipefail = false;
  for (const segment of segments) {
    const words = commandWords(segment);
    if (words.length) {
      const step = stepOf(words);
      stages.push(step);
      programs.add(step.program);
      pipefail ||= step.program === "set" && words.includes("pipefail");
    }
    if (segment.after === "|" || segment.after === "|&") continue;
    const step = stages.find(({ slow }) => slow) ?? stages[0];
    if (step)
      found.push({
        step,
        piped: step !== stages.at(-1),
        after: segment.after,
      });
    else {
      // A keyword such as `done` runs nothing, but what follows it still replaces the exit status.
      const last = found.at(-1);
      if (last && segment.after !== "&&" && segment.after !== "")
        last.after = segment.after;
    }
    stages = [];
  }
  return { found, programs, pipefail };
}

/** `a + b`, naming a repeated command once with its count. */
function combined(names: string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts]
    .map(([name, count]) => (count > 1 ? `${name} (×${count})` : name))
    .join(" + ");
}

export function commandShape(command: string): CommandShape {
  const { found, programs, pipefail } = pipelines(
    tokenize(command, { opaqueSubstitutions: true }),
  );
  const real = found.filter(({ step }) => !step.quiet);
  const slow = real.filter(({ step }) => step.slow);
  const statusHidden = slow.some(
    (pipeline) =>
      (pipeline.piped && !pipefail) ||
      found
        .slice(found.indexOf(pipeline), -1)
        .some(({ after }) => after !== "&&"),
  );
  const shape = (kind: ChainKind, name: string, tokenName = name) => ({
    kind,
    name,
    tokenName,
    programs,
    statusHidden,
  });
  // A sleep of ten seconds or more is a wait, whatever it reads afterwards.
  const waits = !slow.length && found.some(({ step }) => step.wait);
  if (real.length <= 1) {
    const name = (real[0] ?? found[0])?.step.name ?? "<other command>";
    return shape(
      "one real command",
      waits && real.length ? `sleep + ${name}` : waits ? "sleep" : name,
    );
  }
  if (!slow.length)
    return shape(
      "chain of quick commands",
      "",
      `chain: ${[...new Set(real.map(({ step }) => step.program))].sort().join(", ")}`,
    );
  return shape(
    slow.length === 1
      ? "chain with one slow command"
      : "chain with two or more slow commands",
    combined(slow.map(({ step }) => step.name)),
  );
}
