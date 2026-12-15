// The one rule for keeping the writer session's credentials out of text: exact secrets longest first, then
// credential shapes. Callers keep their own bounding, control-character stripping and error-message mutation.

const REDACTED = "[REDACTED]";

// GitHub's own token shapes. No word boundaries: a token glued to other text is still a token. A stateless `ghs_`
// token is JWT-like, so `-` and an inner `.` belong to it; a `.` counts only when a token character follows, so a
// sentence's final period is kept.
const TOKEN_PATTERN =
  /(?:gh[pousr]_|github_pat_)(?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){20,}/giu;
// Credentials besides GitHub's own tokens: JWTs, and a `Bearer`, `Basic` or `token` word followed by a value long
// enough to be a credential, so "access token is expired" survives.
const OTHER_CREDENTIALS =
  /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*|\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{20,}/giu;
// Base64 of `x-access-token:` at the start of an encoded credential.
const BASIC_CREDENTIAL_PREFIX = new RegExp(
  "eC1hY2Nlc3MtdG9rZW46[A-Za-z0-9+/_=-]*",
  "gu",
);

/** `text` with every secret in `secrets` and every credential shape replaced by `[REDACTED]`. */
export function redact(text: string, secrets: readonly string[]): string {
  let output = text;
  // Longest first, so a secret that contains another (the decoded credential holds the token) goes whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    if (secret) output = output.replaceAll(secret, REDACTED);
  return (
    output
      // A JSON-style header: the quoted value goes, whatever its length or scheme.
      .replace(/("Authorization"\s*:\s*)"[^"\r\n]*"/giu, `$1"${REDACTED}"`)
      .replace(/(Authorization:\s*)[^\r\n]+/giu, `$1${REDACTED}`)
      // Userinfo runs to the last `@` in the URL token, so a `/` or `@` inside a password is redacted too.
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)\S*@/giu, `$1${REDACTED}@`)
      .replace(TOKEN_PATTERN, REDACTED)
      .replace(OTHER_CREDENTIALS, REDACTED)
      .replace(BASIC_CREDENTIAL_PREFIX, REDACTED)
  );
}
