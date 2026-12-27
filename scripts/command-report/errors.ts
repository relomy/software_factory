// The errors the command report knows. Each has a fixed name, so no output text is ever printed. A program's message
// counts only when the command ran that program: a file that quotes an error is not the error.

export interface FailedOutput {
  tool: string;
  output: string;
  isError: boolean;
  /** The programs a shell command ran; empty for other tools. */
  programs: Set<string>;
}

interface LineRule {
  name: string;
  /** The message counts when the command ran one of these, or always when absent. */
  programs?: string[];
  line: RegExp;
}

// `(eval):3:`, `zsh:1:` and `bash: line 2:` are the shell's own prefixes.
const LINE_RULES: LineRule[] = [
  {
    name: "GNU-only sed syntax on macOS sed",
    programs: ["sed"],
    line: /^sed: .*(?:command \w expects|extra characters at the end|invalid command code|undefined label|unescaped newline|illegal option|-I or -i may not)/u,
  },
  {
    name: "other sed script error",
    programs: ["sed"],
    line: /^sed: .*(?:bad flag|unterminated)/u,
  },
  {
    name: "shell glob matched nothing (zsh)",
    line: /^(?:\(eval\):\d+:|zsh:\d*:?) no matches found/u,
  },
  {
    name: "shell could not lower a background job's priority (harmless)",
    line: /nice\(\d+\) failed: operation not permitted/iu,
  },
  {
    name: "command not found",
    line: /^(?:\(eval\):\d+:|zsh:\d*:?|bash:(?: line \d+:)?)[^\n]*command not found/u,
  },
  {
    name: "npx package not installed",
    programs: ["npx"],
    line: /npm error npx canceled due to missing packages/u,
  },
  {
    name: "file or directory not found",
    programs: [
      "cat",
      "tail",
      "head",
      "ls",
      "cp",
      "sed",
      "grep",
      "rg",
      "mv",
      "rm",
      "wc",
    ],
    line: /^(?:cat|tail|head|ls|cp|sed|grep|rg|mv|rm|wc): [^\n]*No such file or directory/u,
  },
  {
    name: "head given an illegal line count",
    programs: ["head"],
    line: /^head: illegal line count/u,
  },
  {
    name: "git error (fatal or unknown path)",
    programs: ["git"],
    line: /^(?:fatal: |error: pathspec )/u,
  },
];

const REFUSAL = /operation not permitted/iu;

/** A refusal reported by the shell or by one of the programs run, not one quoted in a file. */
function refused(line: string, programs: Set<string>): boolean {
  if (!REFUSAL.test(line) || /nice\(\d+\) failed/u.test(line)) return false;
  if (
    /^(?:\(eval\):\d+:|zsh:|bash:|sandbox-exec:|PermissionError:)/u.test(line)
  )
    return true;
  const prefix = /^([\w-]+): /u.exec(line)?.[1];
  return prefix !== undefined && programs.has(prefix);
}

// Messages the harness writes itself, in a result marked as an error.
const HARNESS_RULES: [RegExp, string][] = [
  [
    /does not match required schema/u,
    "result rejected: does not match the required schema",
  ],
  [/InputValidationError/u, "tool input rejected (InputValidationError)"],
  [
    /String to replace not found|matches of the string to replace/u,
    "file edit did not match the file",
  ],
  [/^File does not exist/u, "read of a file that does not exist"],
  [/Blocked: sleep/u, "harness blocked a sleep"],
  [/Dangerous rm operation/u, "harness blocked a dangerous rm"],
  [/can't be sure it read this command/u, "harness could not check a command"],
  [/Command timed out|timed out after/u, "command timed out"],
];

/** The names of the known errors in one result, each once. */
export function knownErrors({
  tool,
  output,
  isError,
  programs,
}: FailedOutput): string[] {
  if (
    isError &&
    output.startsWith("<tool_use_error>") &&
    output.includes("No such tool available")
  )
    return [
      `call to a tool that does not exist: ${/^bash(?:[_-]?placeholder)?$/iu.test(tool) ? "bash" : "another name"}`,
    ];
  const found = new Set<string>();
  if (tool === "Bash")
    for (const line of output.split("\n")) {
      for (const rule of LINE_RULES)
        if (
          (!rule.programs ||
            rule.programs.some((name) => programs.has(name))) &&
          rule.line.test(line)
        )
          found.add(rule.name);
      if (refused(line, programs))
        found.add("operation not permitted (sandbox refusal)");
    }
  if (isError) {
    const head = output.slice(0, 600);
    for (const [shape, name] of HARNESS_RULES)
      if (shape.test(head)) found.add(name);
  }
  return [...found];
}
