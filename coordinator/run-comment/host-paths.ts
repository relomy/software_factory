// What a run comment leaves out of the host it ran on: a session's path, and a home or temporary directory in text. Private
// to `coordinator/run-comment.ts`.

// A model observation as the comment shows it: the session's host path stays in the saved record, not in the comment.
export function withoutSessionPath(observation: unknown) {
  const { provenance, ...rest } = observation as {
    provenance?: Record<string, unknown> | null;
  };
  if (!provenance || typeof provenance !== "object") return observation;
  const { sessionPath: _sessionPath, ...kept } = provenance;
  return { ...rest, provenance: kept };
}

// A home directory (macOS, Linux, root) is `~`; a macOS per-user temporary directory is `$TMPDIR`, its random name left out.
const HOME = /\/(?:Users|home)\/[^/\s'"`]+|(?<![^\s'"`=:])\/root(?![\w.-])/gu;
const TEMPORARY = /(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+\/[TC]\b/gu;

/** Text as the comment shows it, without the host's home or temporary directory. */
export const textWithoutHostPaths = (text: string) =>
  text.replace(TEMPORARY, "$TMPDIR").replace(HOME, "~");
