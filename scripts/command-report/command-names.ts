// The one rule for what counts as "the same command" in the command report, and which commands are slow.
//
// A command line is split with the tokenizer (quotes and here-documents are followed, so script text in a
// here-document is not a command). Commands joined by `|` are one pipeline, named by its first slow command, or else
// its first command: the rest only filter output. From each command, leading keywords, variable assignments,
// wrappers (`timeout`, `env`, `xargs`, `rtk`, ...) and redirections are removed, and the text given to `bash -c` is
// read as commands. The name is then built only from the lists in this file, so that an argument's text is never
// printed; a word that is not listed shows as `<name>`:
//   - the program, when it is a listed one or a script inside the repository, else `<other command>`;
//   - its subcommand, npm script, tool or script path (`npm run check`, `git diff`,
//     `node scripts/run-unit-tests.mjs`); a script outside the repository is `<script>`;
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
  /** A test, lint, type or format check is among the commands. */
  checks: boolean;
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
const words = (list: string) => new Set(list.split(" "));
const PACKAGE_COMMANDS = words(
  "run test ci install i exec publish ls view outdated why start add remove",
);
const SUBCOMMANDS: Record<string, Set<string>> = {
  npm: PACKAGE_COMMANDS,
  pnpm: PACKAGE_COMMANDS,
  yarn: PACKAGE_COMMANDS,
  git: words(
    "add am apply bisect blame branch checkout cherry-pick clean clone commit config describe diff fetch grep init " +
      "log ls-files ls-remote ls-tree merge merge-base mv pull push rebase reflog remote reset restore rev-list " +
      "rev-parse revert rm shortlog show stash status switch symbolic-ref tag worktree cat-file check-ignore " +
      "for-each-ref hash-object update-index write-tree",
  ),
  gh: words("api auth issue label pr release repo run search workflow"),
  dotnet: words("add build format list publish restore run test tool"),
  cargo: words("build check clippy fmt run test"),
  go: words("build fmt run test vet"),
  uv: words("add lock pip run sync tool venv"),
};
const GH_VERBS = words(
  "checkout checks close comment create diff download edit list merge ready rerun review status view watch",
);
// What `npx`, `pnpm exec` and `uv run` may name.
const TOOLS = words(
  "depcruise dev eslint mypy oxfmt oxlint playwright prettier pytest python python3 quality ruff stryker tsc tsx " +
    "vite vitest",
);
// An npm script or make target: a usual verb, with up to three short lower-case parts (`check:functions`).
const SCRIPT_NAME = /^([a-z]+)(?:[:.-][a-z]{1,12}){0,3}$/u;
const SCRIPT_VERBS = words(
  "acceptance all boundaries build bundle check ci clean compile coverage dashboard deploy dev docs e2e format " +
    "generate install lint migrate mutation onboard preview ratchet seed serve setup smoke start test typecheck " +
    "verify watch",
);
const MODULES = words(
  "http.server json.tool mypy pip pytest ruff unittest venv",
);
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
// Flags whose value is the next word, so the value is not read as a subcommand or a script.
const PACKAGE_VALUES = words(
  "--prefix --dir -C --filter -w --workspace --otp --token --registry",
);
const VALUE_FLAGS: Record<string, Set<string>> = {
  npm: PACKAGE_VALUES,
  pnpm: PACKAGE_VALUES,
  yarn: PACKAGE_VALUES,
  git: words("-C -c --git-dir --work-tree"),
  gh: words("-R --repo -H --header --hostname"),
  node: words("--import --require -r --loader"),
  uv: words("--directory --project --with -p --python"),
  dotnet: words("-c -v -f --configuration --framework --verbosity"),
  make: words("-C -f -j"),
};
// A wrapper's own flags that take the next word.
const WRAPPER_VALUES = words("-s -k -n -I -P -L -u");

const LEADING_KEYWORDS = new Set(
  "do then else elif ! { } time if while until".split(" "),
);
const WHOLE_KEYWORDS = new Set("for case done fi esac function".split(" "));
const WRAPPERS = new Set(
  "timeout gtimeout env nohup nice command exec stdbuf xargs rtk".split(" "),
);
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/u;
const TEST_FILE =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.cs$|(?:^|\/)test_[\w-]+\.py$|_test\.(?:py|go)$/u;
const SCRIPT_PATH =
  /^(?:\.\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:sh|ts|mjs|cjs|js|py)$/u;

/** A path inside the checkout the command ran in, or unchanged. */
const checkoutPath = (path: string) =>
  path
    .replace(/^.*\/(?:repository|worktrees\/[^/]+(?:\/[^/]+)?)\//u, "")
    .replace(/^\.\//u, "");

const isRepositoryScript = (path: string) =>
  !path.startsWith("/") && !path.includes("..") && SCRIPT_PATH.test(path);

/** The command without keywords, assignments, wrappers and redirections; empty when nothing runs. */
function commandWords(segment: Segment): string[] {
  const found: string[] = [];
  let skip = false;
  for (const { text } of segment.words) {
    if (skip) skip = false;
    else if (/^(?:\d*|&)[<>]/u.test(text))
      skip = /^(?:\d*|&)(?:>>?|<)$/u.test(text);
    else found.push(text);
  }
  if (WHOLE_KEYWORDS.has(found[0] ?? "")) return [];
  return found.slice(commandStart(found));
}

/** Where the command itself starts, past what only sets it up. */
function commandStart(found: string[]): number {
  let start = 0;
  let wrapper = "";
  let skip = false;
  for (const word of found) {
    if (skip) skip = false;
    else if (WRAPPERS.has(word)) wrapper = word;
    else if (wrapper && word.startsWith("-")) skip = WRAPPER_VALUES.has(word);
    else if (
      !(LEADING_KEYWORDS.has(word) || ASSIGNMENT.test(word)) &&
      !(wrapper && /^\d+(?:\.\d+)?[smh]?$/u.test(word)) &&
      !(wrapper === "rtk" && (word === "bypass" || word === "proxy"))
    )
      break;
    start += 1;
  }
  return start;
}

interface Step {
  name: string;
  program: string;
  slow: boolean;
  check: boolean;
  quiet: boolean;
  wait: boolean;
}

function programOf(word: string): string {
  const path = checkoutPath(word);
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (KNOWN.has(base)) return base;
  return isRepositoryScript(path) ? path : "<other command>";
}

/** The arguments that are not flags or a flag's value. */
function operands(program: string, args: string[]): string[] {
  const found: string[] = [];
  let skip = false;
  for (const arg of args) {
    if (skip) skip = false;
    else if (VALUE_FLAGS[program]?.has(arg)) skip = true;
    // An empty word is a variable or a substitution: it stands for something.
    else if (!arg.startsWith("-")) found.push(arg);
  }
  return found;
}

const isScriptName = (word: string) =>
  SCRIPT_VERBS.has(SCRIPT_NAME.exec(word)?.[1] ?? "");

const listed = (word: string, allowed: (word: string) => boolean) =>
  allowed(word) ? word : "<name>";

/** The words that name what `program` was asked to do, and the operands left over. */
function subject(program: string, args: string[]): [string[], string[]] {
  const rest = operands(program, args);
  if (INTERPRETERS.has(program)) return interpreted(program, args, rest);
  const named: string[] = [];
  const name = (allowed: (word: string) => boolean) => {
    const word = rest[named.length];
    if (word !== undefined) named.push(listed(word, allowed));
  };
  const tool = (word: string) => TOOLS.has(word);
  if (program === "npx") name(tool);
  else if (program === "make") name(isScriptName);
  else {
    const known = SUBCOMMANDS[program];
    // `pnpm lint` runs a script without `run`.
    const script = program === "pnpm" || program === "yarn";
    if (known)
      name((word) => known.has(word) || (script && isScriptName(word)));
    const [first] = named;
    if (program === "gh") name((word) => GH_VERBS.has(word));
    else if (first === "exec" || (program === "uv" && first === "run"))
      name(tool);
    else if (first === "run" && ["npm", "pnpm", "yarn"].includes(program))
      name(isScriptName);
  }
  return [named, rest.slice(named.length)];
}

function interpreted(
  program: string,
  args: string[],
  rest: string[],
): [string[], string[]] {
  if (program === "node" && args.includes("--test")) return [["--test"], rest];
  const module = args.indexOf("-m");
  if (program.startsWith("python") && module >= 0)
    return [
      ["-m", listed(args[module + 1] ?? "", (word) => MODULES.has(word))],
      rest.slice(1),
    ];
  const inline = SHELLS.has(program)
    ? /^-[a-z]*c$/u
    : program === "node"
      ? /^(?:-e|-p|--eval|--print)$/u
      : /^-c$/u;
  const [script, ...others] = rest;
  if (
    args.some((arg) => inline.test(arg)) ||
    script === undefined ||
    script === "-"
  )
    return [["<inline>"], []];
  const path = checkoutPath(script);
  return [[isRepositoryScript(path) ? path : "<script>"], others];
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

const CHECK_PROGRAMS = new Set(
  "vitest pytest tsc oxlint oxfmt eslint ruff prettier mypy pyright basedpyright".split(
    " ",
  ),
);
// An npm script, make target, subcommand or repository script whose name says it tests or checks.
const CHECK_WORD =
  /(?:^|[/_.:-])(?:test|tests|check|checks|lint|typecheck|verify|smoke|e2e|acceptance|ratchet|mutation|boundaries)(?=$|[/_.:-])|^--test$|unit-tests/u;

/** Whether a slow command is one of the repository's tests or checks. */
const isCheck = (program: string, named: string[]) =>
  CHECK_PROGRAMS.has(program) ||
  CHECK_WORD.test(program.endsWith(".sh") ? program : "") ||
  named.some((word) => CHECK_WORD.test(word) || CHECK_PROGRAMS.has(word));

function stepOf(found: string[]): Step {
  const [first = "", ...args] = found;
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
    check: slow && isCheck(program, named),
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

/** The segments, with the text a shell is given by `-c` in place of the shell. */
function unwrapped(segments: Segment[], depth = 0): Segment[] {
  return segments.flatMap((segment) => {
    const [first = "", flag = "", script] = commandWords(segment);
    if (
      depth > 1 ||
      !SHELLS.has(programOf(first)) ||
      !/^-[a-z]*c$/u.test(flag) ||
      !script
    )
      return [segment];
    const inner = unwrapped(
      tokenize(script, { opaqueSubstitutions: true }),
      depth + 1,
    );
    const last = inner.at(-1);
    if (last) last.after = segment.after;
    return inner;
  });
}

function pipelines(segments: Segment[]) {
  const found: Pipeline[] = [];
  const programs = new Set<string>();
  let stages: Step[] = [];
  let pipefail = false;
  for (const segment of segments) {
    const named = commandWords(segment);
    if (named.length) {
      const step = stepOf(named);
      stages.push(step);
      programs.add(step.program);
      pipefail ||= step.program === "set" && named.includes("pipefail");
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
    unwrapped(tokenize(command, { opaqueSubstitutions: true })),
  );
  const real = found.filter(({ step }) => !step.quiet);
  const slow = real.filter(({ step }) => step.slow);
  const statusHidden = slow.some(
    (pipeline) =>
      (pipeline.piped && !pipefail) ||
      found
        .slice(found.indexOf(pipeline), -1)
        .some(({ after }) => after !== "&&") ||
      // Sent to the background: the call ends before the command does.
      found.slice(found.indexOf(pipeline)).some(({ after }) => after === "&"),
  );
  const shape = (kind: ChainKind, name: string, tokenName = name) => ({
    kind,
    name,
    tokenName,
    checks: slow.some(({ step }) => step.check),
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
