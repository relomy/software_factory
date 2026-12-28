// The `PreToolUse` hook of a Claude phase's `Bash` tool, run by Claude Code as `node claude-bash-hook.ts` with the
// tool call as JSON on stdin. It blocks a command that writes to `/tmp` (a redirect, or `cp`, `mv`, `tee`, `touch`,
// `mkdir` or `mktemp` with a destination there) and tells the model to use `$TMPDIR`: the model sandbox denies `/tmp`
// (ADR 0004), and a failed backup there had let a later edit run with no backup. A command it cannot parse is allowed;
// the sandbox still denies the write. Standalone on purpose: the runner copies this file into the task's directory,
// so it imports nothing from the repository. `agent-phase-preflight.ts` copies it into each Claude task's directory,
// and the `PreToolUse` hook that `claude-agent.ts` configures runs the copy.
import { readFileSync } from "node:fs";

const REASON =
  "Blocked: this command writes to /tmp, which the sandbox denies. Write to $TMPDIR instead (for example `$TMPDIR/name`); nothing in the command ran.";
const WRITERS = new Set(["cp", "mv", "tee", "touch", "mkdir", "mktemp"]);
const DESTINATION_ONLY = new Set(["cp", "mv"]);

// A word of the command: its text with the quotes removed, and whether any part was quoted.
interface Word {
  text: string;
  quoted: boolean;
}

// The words of one simple command and the redirect targets in it; `undefined` when the quoting does not close.
interface Simple {
  words: Word[];
  targets: string[];
}

// `word` with `text` added to it; `quoted` when `word` was already quoted or this part is.
function append(word: Word | undefined, text: string, quoted: boolean): Word {
  return {
    text: (word?.text ?? "") + text,
    quoted: quoted || word?.quoted === true,
  };
}

function isTemporaryPath(path: string) {
  return /^(?:\/private)?\/tmp(?:\/|$)/u.test(path);
}

// Skip a heredoc body that starts after the newline at `from`; returns the index after its terminator line.
function skipHeredoc(command: string, from: number, delimiter: string) {
  let position = from;
  while (position < command.length) {
    const end = command.indexOf("\n", position);
    const line = command.slice(position, end === -1 ? command.length : end);
    position = end === -1 ? command.length : end + 1;
    if (line.replace(/^\t+/u, "") === delimiter) break;
  }
  return position;
}

// Split the command into simple commands at unquoted `;`, `&`, `|` and newlines, reading each as words and redirects.
function parse(command: string): Simple[] | undefined {
  const simples: Simple[] = [];
  let words: Word[] = [];
  let targets: string[] = [];
  let current: Word | undefined;
  let redirect = false;
  // Whether the open redirect reads (`<`, `<<<`): its word is no destination.
  let reading = false;
  const pendingHeredocs: string[] = [];
  const endWord = () => {
    if (current === undefined) return;
    if (redirect && !current.quoted && current.text === "&") {
      // `>& file`: the file is the next word, so the redirect stays open.
      current = undefined;
      return;
    }
    if (redirect && !current.quoted && /^&?\d*-?$/u.test(current.text)) {
      // `>&2`, `2>&1`: a descriptor, not a file.
    } else if (redirect && reading) {
      // `< file`, `<<< text`: only read.
    } else if (redirect) targets.push(current.text.replace(/^&/u, ""));
    else words.push(current);
    redirect = false;
    current = undefined;
  };
  const endSimple = () => {
    endWord();
    simples.push({ words, targets });
    words = [];
    targets = [];
    redirect = false;
  };
  let index = 0;
  while (index < command.length) {
    const char = command.charAt(index);
    if (char === "'" || char === '"') {
      const quoted = readQuoted(command, index);
      if (quoted === undefined) return undefined;
      current = append(current, quoted.text, true);
      index = quoted.next;
    } else if (char === "\\" && command.charAt(index + 1) === "\n") {
      // A line continuation joins the lines; it is not part of a word.
      index += 2;
    } else if (char === "\\" && index + 1 < command.length) {
      current = append(current, command.charAt(index + 1), false);
      index += 2;
    } else if (char === "#" && current === undefined && !redirect) {
      // A comment runs to the end of the line; the newline still ends the command.
      const end = command.indexOf("\n", index);
      index = end === -1 ? command.length : end;
    } else if (char === "\n") {
      endSimple();
      index += 1;
      for (const delimiter of pendingHeredocs.splice(0))
        index = skipHeredoc(command, index, delimiter);
    } else if (
      ";|()".includes(char) ||
      (char === "&" && endsCommand(command, index))
    ) {
      endSimple();
      index += 1;
    } else if (opensHeredoc(command, index)) {
      endWord();
      const found = heredocDelimiter(command.slice(index));
      if (found === undefined) return undefined;
      pendingHeredocs.push(found.delimiter);
      index += found.length;
    } else if (
      char === ">" ||
      char === "<" ||
      (char === "&" && command.charAt(index + 1) === ">")
    ) {
      // A bare descriptor number before `>` or `<` belongs to the redirect, not to a word.
      if (
        current !== undefined &&
        !current.quoted &&
        /^\d+$/u.test(current.text)
      )
        current = undefined;
      endWord();
      index += char === "&" ? 2 : 1;
      reading = char === "<";
      const repeats = reading ? "<" : ">|";
      while (index < command.length && repeats.includes(command.charAt(index)))
        index += 1;
      redirect = true;
      if (command.charAt(index) === "&") {
        current = { text: "&", quoted: false };
        index += 1;
      }
    } else if (/\s/u.test(char)) {
      endWord();
      index += 1;
    } else {
      current = append(current, char, false);
      index += 1;
    }
  }
  endSimple();
  return simples;
}

// The text of the quoted string opened at `open` and the index after it; `undefined` when it does not close.
function readQuoted(command: string, open: number) {
  const single = command.charAt(open) === "'";
  const close = single
    ? command.indexOf("'", open + 1)
    : closingDouble(command, open);
  if (close === -1) return undefined;
  const inner = command.slice(open + 1, close);
  return {
    text: single ? inner : inner.replace(/\\(["\\$`])/gu, "$1"),
    next: close + 1,
  };
}

// The delimiter word of the heredoc that `text` starts with (`<<'EOF'`, `<<-EOF`) and the length of its opening.
function heredocDelimiter(text: string) {
  const found = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|\\?([\w.-]+))/u.exec(text);
  const delimiter = found?.slice(1).find((group) => group !== undefined);
  return found === null || delimiter === undefined
    ? undefined
    : { delimiter, length: found[0].length };
}

// Whether `<<` at `index` opens a heredoc rather than a here-string (`<<<`).
function opensHeredoc(command: string, index: number) {
  return command.startsWith("<<", index) && command.charAt(index + 2) !== "<";
}

// Whether the `&` at `index` ends a command rather than belonging to `&>`, `>&` or `<&`.
function endsCommand(command: string, index: number) {
  return (
    !/[<>]/u.test(command.charAt(index - 1)) &&
    command.charAt(index + 1) !== ">"
  );
}

// The index of the `"` that closes the double-quoted text opened at `open`, or -1. A `$(…)` inside it is skipped whole:
// its own quotes, heredoc text and `)` do not close the string.
function closingDouble(command: string, open: number) {
  for (let index = open + 1; index < command.length; index += 1) {
    if (command.charAt(index) === "\\") index += 1;
    else if (command.startsWith("$(", index)) {
      const after = closingSubstitution(command, index + 1);
      if (after === -1) return -1;
      index = after - 1;
    } else if (command.charAt(index) === '"') return index;
  }
  return -1;
}

// The index after the `)` that closes the `(` at `open`, or -1: past nested parentheses, quoted text and heredoc bodies.
function closingSubstitution(command: string, open: number) {
  let depth = 0;
  const pendingHeredocs: string[] = [];
  let index = open;
  while (index < command.length) {
    const char = command.charAt(index);
    if (char === "'" || char === '"') {
      const close =
        char === "'"
          ? command.indexOf("'", index + 1)
          : closingDouble(command, index);
      if (close === -1) return -1;
      index = close + 1;
    } else if (char === "\\") index += 2;
    else if (char === "\n") {
      index += 1;
      for (const delimiter of pendingHeredocs.splice(0))
        index = skipHeredoc(command, index, delimiter);
    } else if (opensHeredoc(command, index)) {
      const found = heredocDelimiter(command.slice(index));
      if (found === undefined) return -1;
      pendingHeredocs.push(found.delimiter);
      index += found.length;
    } else {
      index += 1;
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) return index;
      }
    }
  }
  return -1;
}

// An option that takes a value, in its short and its long form.
interface ValueOption {
  short: RegExp;
  long: RegExp;
}

interface OptionUse {
  value: string;
  word: number | undefined;
}

// The option that names the directory a writer puts its files in: `cp -t DIR`, `--target-directory DIR`, `mktemp -p DIR`.
const TARGET_DIRECTORY = {
  short: /^-[A-Za-z]*?t(.*)$/u,
  long: /^--target-directory(?:=(.*))?$/u,
};
const DIRECTORY_OPTIONS: Readonly<Record<string, ValueOption>> = {
  cp: TARGET_DIRECTORY,
  mv: TARGET_DIRECTORY,
  mktemp: { short: /^-[A-Za-z]*?p(.*)$/u, long: /^--tmpdir(?:=(.*))?$/u },
};
// The option whose value is a file the command only reads: `touch -r REFERENCE`.
const READ_OPTIONS: Readonly<Record<string, ValueOption>> = {
  touch: { short: /^-[A-Za-z]*?r(.*)$/u, long: /^--reference(?:=(.*))?$/u },
};
// Words that run the command after them: wrappers (`sudo cp a /tmp/b` writes like `cp a /tmp/b`) and the shell keywords
// that start a command (`then cp a /tmp/b`, `{ cp a /tmp/b; }`).
const WRAPPERS = new Set([
  "sudo",
  "command",
  "env",
  "time",
  "exec",
  "nohup",
  "nice",
  "builtin",
  "!",
  "{",
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
]);

// The index of the command's own name: past `VAR=value` words, and past a wrapper and its options.
function commandIndex(texts: string[]) {
  let wrapped = false;
  return texts.findIndex((text) => {
    if (/^\w+=/u.test(text) || (wrapped && text.startsWith("-"))) return false;
    if (WRAPPERS.has(text.slice(text.lastIndexOf("/") + 1))) {
      wrapped = true;
      return false;
    }
    return true;
  });
}

// Each use of `option` in `args`: its value, and the index of the word that holds the value by itself. The attached
// form (`-t/tmp`), the cluster (`-rt /tmp`) and the separate word all count.
function optionUses(
  option: ValueOption | undefined,
  args: string[],
): OptionUse[] {
  if (option === undefined) return [];
  return args.flatMap((argument, position): OptionUse[] => {
    const match = option.long.exec(argument) ?? option.short.exec(argument);
    if (match === null) return [];
    if (match[1]) return [{ value: match[1], word: undefined }];
    const next = args[position + 1];
    return next === undefined ? [] : [{ value: next, word: position + 1 }];
  });
}

// Whether a simple command writes to a temporary path.
function writesTemporary({ words, targets }: Simple) {
  if (targets.some(isTemporaryPath)) return true;
  const texts = words.map((word) => word.text);
  const first = commandIndex(texts);
  const name = texts[first]?.split("/").at(-1);
  if (name === undefined || !WRITERS.has(name)) return false;
  const args = texts.slice(first + 1);
  const directories = optionUses(DIRECTORY_OPTIONS[name], args);
  if (directories.some(({ value }) => isTemporaryPath(value))) return true;
  const valued = new Set(
    [...directories, ...optionUses(READ_OPTIONS[name], args)].map(
      ({ word }) => word,
    ),
  );
  const operands = args.filter(
    (argument, position) => !argument.startsWith("-") && !valued.has(position),
  );
  const last = operands.at(-1);
  // `cp -t DIR a b` has no destination among its operands.
  if (DESTINATION_ONLY.has(name))
    return (
      directories.length === 0 && last !== undefined && isTemporaryPath(last)
    );
  return operands.some(isTemporaryPath);
}

// The reason to block `command`, or `undefined` to allow it.
function blockReason(command: string) {
  try {
    const simples = parse(command);
    return simples?.some(writesTemporary) ? REASON : undefined;
  } catch {
    return undefined;
  }
}

function commandOf(input: string) {
  try {
    const parsed: unknown = JSON.parse(input);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("tool_input" in parsed)
    )
      return undefined;
    const toolInput = parsed.tool_input;
    if (
      typeof toolInput !== "object" ||
      toolInput === null ||
      !("command" in toolInput)
    )
      return undefined;
    return typeof toolInput.command === "string"
      ? toolInput.command
      : undefined;
  } catch {
    return undefined;
  }
}

// Nothing imports this file, so it reads stdin whatever path it was started through; a guard comparing `argv[1]` with
// `import.meta.filename` is false behind a symlinked directory and would silently allow every command.
const command = commandOf(readFileSync(0, "utf8"));
const reason = command === undefined ? undefined : blockReason(command);
if (reason !== undefined) {
  process.stderr.write(`${reason}\n`);
  process.exitCode = 2;
}
