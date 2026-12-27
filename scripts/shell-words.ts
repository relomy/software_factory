// Splits a shell command line into simple commands and their words, for
// `gh-pr-command.ts` and `command-report/command-names.ts`. It is a reader for the commands an agent writes, not a
// shell: it follows quotes, `&&`, `||`, `;`, `|`, `&`, `(`, `)`, newlines,
// comments and here-documents, noting the operator that ends each command
// (including the `"$(cat <<'EOF' ... EOF)"` form).
// It does not expand variables or run command substitutions; a word that
// contains one is marked `dynamic`.

export interface Word {
  text: string;
  dynamic: boolean;
}

export interface Segment {
  words: Word[];
  stdin?: string;
  /** The operator that ended the command: `|`, `&&`, `||`, `;`, `&`, `(`, `)`, a newline, or empty at the end. */
  after: string;
}

export interface TokenizeOptions {
  /** Treat an unquoted `$(...)` as one dynamic word instead of giving its commands as segments. One that is the value
   * of an assignment still gives them: it is how an agent captures a command's output. */
  opaqueSubstitutions?: boolean;
}

// Where to go on from the `$` of an unquoted `$(`.
function afterDollar(
  source: string,
  index: number,
  wordSoFar: string,
  options: TokenizeOptions | undefined,
): number {
  return options?.opaqueSubstitutions && !/^\w+\+?=$/.test(wordSoFar)
    ? skipSubstitution(source, index)
    : index + 1;
}

// `||`, `&&` and `|&` reach `endSegment` one character at a time, with no words between.
function joinedSeparator(previous: string, next: string): string {
  if (previous === ")") return next;
  return previous === next && /[|&]/.test(next) ? previous + next : previous;
}

const HEREDOC_SUBSTITUTION =
  /^\$\(\s*cat\s+<<(-?)\s*(['"]?)([\w.-]+)\2[ \t]*\n/;

// A here-document body starting at `start`, up to the line `delimiter`.
function readHeredoc(
  source: string,
  start: number,
  delimiter: string,
  stripTabs: boolean,
): { body: string; end: number } {
  const lines: string[] = [];
  let position = start;
  while (position < source.length) {
    const newline = source.indexOf("\n", position);
    const lineEnd = newline === -1 ? source.length : newline;
    const line = source.slice(position, lineEnd);
    position = newline === -1 ? source.length : newline + 1;
    if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter)
      return { body: lines.join("\n"), end: position };
    lines.push(stripTabs ? line.replace(/^\t+/, "") : line);
  }
  return { body: lines.join("\n"), end: position };
}

// The index after the `)` that closes the `$(` opening at `start`.
function skipSubstitution(source: string, start: number): number {
  let depth = 0;
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === "(") depth += 1;
    else if (source[index] === ")") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return source.length;
}

const NAME_CHARACTER = /[A-Za-z0-9_]/;

function skipVariable(source: string, start: number): number {
  if (source[start + 1] === "{") {
    const close = source.indexOf("}", start);
    return close === -1 ? source.length : close + 1;
  }
  let index = start + 1;
  while (index < source.length && NAME_CHARACTER.test(source[index] ?? ""))
    index += 1;
  return index;
}

const startsExpansion = (character: string | undefined): boolean =>
  character !== undefined && /[A-Za-z_{]/.test(character);

export function tokenize(source: string, options?: TokenizeOptions): Segment[] {
  const segments: Segment[] = [];
  let words: Word[] = [];
  let segment: Segment = { words, after: "" };
  let text = "";
  let dynamic = false;
  let started = false;
  const pending: Array<{
    delimiter: string;
    stripTabs: boolean;
    segment: Segment;
  }> = [];

  const endWord = (): void => {
    if (started) words.push({ text, dynamic });
    text = "";
    dynamic = false;
    started = false;
  };
  const endSegment = (separator: string): void => {
    endWord();
    const previous = segments.at(-1);
    if (words.length) {
      // The same object: a here-document body is added to it after this.
      segment.after = separator;
      segments.push(segment);
    } else if (previous)
      previous.after = joinedSeparator(previous.after, separator);
    words = [];
    segment = { words, after: "" };
  };

  let index = 0;
  while (index < source.length) {
    const character = source[index] as string;
    if (character === "\n") {
      endSegment(character);
      index += 1;
      for (const heredoc of pending.splice(0)) {
        const read = readHeredoc(
          source,
          index,
          heredoc.delimiter,
          heredoc.stripTabs,
        );
        heredoc.segment.stdin = read.body;
        index = read.end;
      }
    } else if (character === " " || character === "\t") {
      endWord();
      index += 1;
    } else if (character === "#" && !started) {
      const newline = source.indexOf("\n", index);
      index = newline === -1 ? source.length : newline;
    } else if (
      character === ";" ||
      character === "|" ||
      character === "(" ||
      character === ")" ||
      (character === "&" && !/[<>]/.test(source[index - 1] ?? ""))
    ) {
      endSegment(character);
      index += 1;
    } else if (character === "<" && source.startsWith("<<", index)) {
      if (source[index + 2] === "<") {
        // A here-string takes its word as an ordinary argument.
        index += 3;
        continue;
      }
      endWord();
      const match = /^<<(-?)[ \t]*\\?(['"]?)([\w.-]+)\2/.exec(
        source.slice(index),
      );
      if (!match) {
        index += 2;
        continue;
      }
      pending.push({
        delimiter: match[3] as string,
        stripTabs: match[1] === "-",
        segment,
      });
      index += match[0].length;
    } else if (character === "'") {
      const close = source.indexOf("'", index + 1);
      const end = close === -1 ? source.length : close;
      text += source.slice(index + 1, end);
      started = true;
      index = end + 1;
    } else if (character === '"') {
      started = true;
      index += 1;
      while (index < source.length && source[index] !== '"') {
        const inner = source[index] as string;
        if (inner === "\\") {
          const next = source[index + 1] ?? "";
          if (next === "\n") {
            // A line continuation.
          } else if ('$`"\\'.includes(next)) text += next;
          else text += `\\${next}`;
          index += 2;
        } else if (inner === "$" && source[index + 1] === "(") {
          const heredoc = HEREDOC_SUBSTITUTION.exec(source.slice(index));
          if (heredoc) {
            const read = readHeredoc(
              source,
              index + heredoc[0].length,
              heredoc[3] as string,
              heredoc[1] === "-",
            );
            const rest = /^\s*\)/.exec(source.slice(read.end));
            if (rest) {
              text += read.body;
              index = read.end + rest[0].length;
              continue;
            }
          }
          dynamic = true;
          index = skipSubstitution(source, index);
        } else if (inner === "`") {
          dynamic = true;
          const close = source.indexOf("`", index + 1);
          index = close === -1 ? source.length : close + 1;
        } else if (inner === "$" && startsExpansion(source[index + 1])) {
          dynamic = true;
          index = skipVariable(source, index);
        } else {
          text += inner;
          index += 1;
        }
      }
      index += 1;
    } else if (character === "\\") {
      const next = source[index + 1];
      if (next !== "\n" && next !== undefined) {
        text += next;
        started = true;
      }
      index += 2;
    } else if (character === "$" && source[index + 1] === "(") {
      // The substitution's own commands become segments after the `(`.
      dynamic = true;
      started = true;
      index = afterDollar(source, index, text, options);
    } else if (character === "$" && source[index + 1] === "'") {
      dynamic = true;
      started = true;
      let end = index + 2;
      while (end < source.length && source[end] !== "'")
        end += source[end] === "\\" ? 2 : 1;
      index = end + 1;
    } else if (character === "$" && startsExpansion(source[index + 1])) {
      dynamic = true;
      started = true;
      index = skipVariable(source, index);
    } else if (character === "`") {
      dynamic = true;
      started = true;
      const close = source.indexOf("`", index + 1);
      index = close === -1 ? source.length : close + 1;
    } else {
      text += character;
      started = true;
      index += 1;
    }
  }
  endSegment("");
  return segments;
}
