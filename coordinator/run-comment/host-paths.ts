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

// The path part of a web address can look like a home directory (`/home/help`), so an address is left as written.
// It ends at a shell separator, so a path joined to it in a command is still cleaned.
const WEB_ADDRESS = /(https?:\/\/(?:(?!&&)[^\s<>"'`|;,])+)/giu;
const outsideWebAddresses = (text: string, clean: (part: string) => string) =>
  text
    .split(WEB_ADDRESS)
    .map((part, index) => (index % 2 ? part : clean(part)))
    .join("");

/** Text as the comment shows it, without the host's home or temporary directory. */
export const textWithoutHostPaths = (text: string) =>
  outsideWebAddresses(text, (part) =>
    part.replace(TEMPORARY, "$TMPDIR").replace(HOME, "~"),
  );

// An absolute path under a system directory. A route such as `/health` is no host path and stays.
const SYSTEM_PATH =
  /(?<![\w.~-])(?:\/private)?\/(?:Volumes|etc|mnt|opt|srv|tmp|usr|var)\/[^\s'"`<>()]*/gu;

/** Text for the visible part of a comment, which shows no path of the host at all. */
export const textWithoutAnyHostPath = (text: string) =>
  outsideWebAddresses(textWithoutHostPaths(text), (part) =>
    part.replace(SYSTEM_PATH, "(host path)"),
  );
