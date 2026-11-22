// The single writer-credential check shared by reporting, publication, and the gh adapters.

// Returns the usable token (string or `{ token }`), or undefined when none was supplied.
export function credentialToken(credential: unknown) {
  const token =
    typeof credential === "string"
      ? credential
      : (credential as { token?: unknown } | null | undefined)?.token;
  return typeof token === "string" && token.trim() !== "" ? token : undefined;
}

// A missing credential fails closed unless the caller opts in with `allowGhFallback` (operator decision
// 2026-11-09: issue #1 deferred, so production wiring falls back to the current `gh` identity and records it).
// Returns the token, or null when the explicit fallback applies.
export function requireWriterCredential(
  credential: unknown,
  { allowGhFallback = false } = {}
) {
  const token = credentialToken(credential);
  if (token) return token;
  if (allowGhFallback) return null;
  throw new Error(
    "GitHub writes require an explicit scoped credential unless the gh fallback is explicitly allowed"
  );
}
