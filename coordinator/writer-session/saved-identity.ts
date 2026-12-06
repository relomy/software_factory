// The saved writer identity parser: the one place a `writerIdentity` read from a saved run becomes the closed union.
// Private to `coordinator/writer-session.ts`, which re-exports it.
import type { WriterIdentity } from "./types.ts";

/** A saved writer identity the code does not know: a mode it never wrote. */
export const UNRECOGNISED = "unrecognised" as const;

/** What a saved `github-app` identity with no usable login reads as, so a report renders it neutrally. */
export const UNKNOWN_LOGIN = "unknown login";

/** What a saved `writerIdentity` reads as: a known identity, or `unrecognised`. */
export type SavedWriterIdentity = WriterIdentity | typeof UNRECOGNISED;

/**
 * Reads a saved `writerIdentity` (a JSON value, so anything) into the union. The four modes the factory has saved are
 * `github-app`, `explicit-credential`, `gh-fallback` and `none`; any other mode is `unrecognised`, never a fallback.
 * Recognition depends on the mode alone: a missing or non-string login reads as no login (`unknown login` for
 * `github-app`, whose login is never null), so every identity the factory ever saved still reads.
 */
export function parseSavedWriterIdentity(saved: unknown): SavedWriterIdentity {
  if (typeof saved !== "object" || saved === null) return UNRECOGNISED;
  const { mode, login } = saved as { mode?: unknown; login?: unknown };
  const known = typeof login === "string" ? login : null;
  switch (mode) {
    case "none":
      return { mode };
    case "github-app":
      return { mode, login: known ?? UNKNOWN_LOGIN };
    case "explicit-credential":
    case "gh-fallback":
      return { mode, login: known };
    default:
      return UNRECOGNISED;
  }
}
