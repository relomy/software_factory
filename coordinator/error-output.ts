// One bound for every excerpt of model failure output that reaches saved state, the report or the lifecycle
// record. A failed check's finding has its own rule, in `check-output-excerpt.ts`.
export const ERROR_EXCERPT_LIMIT = 4000;

export function errorMessageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The end of the text: the cause of a failure is usually printed last.
export function errorExcerpt(value: unknown): string {
  return String(value).slice(-ERROR_EXCERPT_LIMIT);
}
