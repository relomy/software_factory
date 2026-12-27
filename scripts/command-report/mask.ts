// The last pass over every piece of text the command report prints. Command names are already built from known words
// (command-names.ts); this catches what could still ride in a script, package or repository name.
import { redact } from "../../coordinator/redaction.ts";

const MASK = "[REDACTED]";

const SHAPES = [
  /\b(?:sk|pk|rk|xox[abposr])-[A-Za-z0-9_-]{12,}/gu,
  /\bAKIA[A-Z0-9]{12,}/gu,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu,
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/giu,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/gu,
  /\b(?:password|passwd|secret|api[_-]?key)=\S+/giu,
  // A long run of letters and digits together: a key, a hash or an identifier.
  /(?<![A-Za-z0-9])(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{20,}/gu,
];

export function mask(text: string): string {
  return SHAPES.reduce(
    (masked, shape) => masked.replace(shape, MASK),
    redact(text, []),
  ).replace(/\/(?:Users|home)\/[^/\s]+/gu, "~");
}
