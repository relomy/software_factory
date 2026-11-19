// Fakes shared by the ratchet core tests: a violation builder and a source
// that honours the file scope like a real one.
import type { Source, Violation } from "./ratchet.ts";

export const rule = "eslint(max-lines)";

// Position and message are irrelevant to the rules under test.
export function v(file: string, ruleId = rule): Violation {
  return { file, rule: ruleId, line: 1, column: 1, message: "m" };
}

export function fakeSource(found: Violation[]): Source {
  return (files) =>
    files === undefined
      ? found
      : found.filter(({ file }) => files.includes(file));
}
