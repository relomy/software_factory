// The saved writer identity parser: the one place a `writerIdentity` read from a saved run becomes the closed union.
// Private to `coordinator/writer-session.ts`, which re-exports it.
import type { WriterIdentity } from "./types.ts";

/** A saved writer identity the code does not know: a mode it never wrote, or a login that is not a string. */
export const UNRECOGNISED = "unrecognised" as const;

/** What a saved `writerIdentity` reads as: a known identity, or `unrecognised`. */
export type SavedWriterIdentity = WriterIdentity | typeof UNRECOGNISED;

/**
 * Reads a saved `writerIdentity` (a JSON value, so anything) into the union. The four modes the factory has saved are
 * `github-app`, `explicit-credential`, `gh-fallback` and `none`; any other value is `unrecognised`, never a fallback.
 */
export function parseSavedWriterIdentity(saved: unknown): SavedWriterIdentity {
  if (typeof saved !== "object" || saved === null) return UNRECOGNISED;
  const { mode, login = null } = saved as { mode?: unknown; login?: unknown };
  if (mode === "none") return { mode };
  if (login !== null && typeof login !== "string") return UNRECOGNISED;
  switch (mode) {
    case "github-app":
      return typeof login === "string" ? { mode, login } : UNRECOGNISED;
    case "explicit-credential":
    case "gh-fallback":
      return { mode, login };
    default:
      return UNRECOGNISED;
  }
}
