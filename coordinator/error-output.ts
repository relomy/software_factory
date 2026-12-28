// One bound for every excerpt of model failure output that reaches saved state, the report or the lifecycle
// record. A failed check's finding has its own rule, in `check-output-excerpt.ts`.
export const ERROR_EXCERPT_LIMIT = 4000;

export function errorMessageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function firstErrorLine(error: unknown): string | undefined {
  return errorMessageText(error).trim().split("\n")[0];
}

// The end of the text: the cause of a failure is usually printed last.
export function errorExcerpt(value: unknown): string {
  return String(value).slice(-ERROR_EXCERPT_LIMIT);
}

// A writer of line-based output that can reach a GitHub Actions log, where an agent chooses some of the text (a
// directory name): a line break would start a new line, which Actions could read as a workflow command.
export const oneLine =
  (write: (line: string) => void) =>
  (line: string): void =>
    write(line.replace(/[\r\n]/gu, " "));
