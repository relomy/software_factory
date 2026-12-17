// What `redact` replaces and what it keeps: one corpus of secret shapes through the one function.
import assert from "node:assert/strict";
import test from "node:test";
import { redact } from "./redaction.ts";

// Synthetic, never issued. A stateless installation token is JWT-like after its prefix: `-` and an inner `.`.
const STATELESS = "ghs_abcdefghij0123456789-tail.more_part";
const STATELESS_JWT_LIKE =
  "ghs_123456789_eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJnaXRodWIifQ.c2lnbmF0dXJlMDEyMzQ1Njc4OQ";
const FINE_GRAINED = "github_pat_11ABCDEFG0abcdefghij_klmnopqrst";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
const OPAQUE = "v1.abcDEF123456789ghiJKL0";
const DECODED = "x-access-token:ghs_secretvalue0123456789";
const ENCODED = "eC1hY2Nlc3MtdG9rZW46c2VjcmV0";

for (const [name, text, expected, secrets = []] of [
  [
    "keeps ordinary prose",
    "Your personal access token is expired",
    "Your personal access token is expired",
  ],
  [
    "keeps prose after Basic and Bearer",
    "Basic authentication and Bearer schemes are refused",
    "Basic authentication and Bearer schemes are refused",
  ],
  [
    "redacts a stateless token whole, tail included",
    `got ${STATELESS}.`,
    "got [REDACTED].",
  ],
  [
    "keeps the next line after a token",
    `${STATELESS}\nnext.line`,
    "[REDACTED]\nnext.line",
  ],
  [
    "keeps a URL path after a token",
    `https://x:${STATELESS}/o/r.git`,
    "https://x:[REDACTED]/o/r.git",
  ],
  [
    "redacts every documented prefix",
    "a ghp_AbCdEfGhIjKlMnOpQrStUvWz0123 b gho_AbCdEfGhIjKlMnOpQrStUvWz0123 c github_pat_AbCdEfGhIjKlMnOpQrStUvWz d",
    "a [REDACTED] b [REDACTED] c [REDACTED] d",
  ],
  ["redacts a fine-grained token", `got ${FINE_GRAINED}.`, "got [REDACTED]."],
  [
    "redacts a three-segment stateless token whole",
    `got ${STATELESS_JWT_LIKE}.`,
    "got [REDACTED].",
  ],
  [
    "redacts two tokens separated by a space",
    `${STATELESS} ${FINE_GRAINED}`,
    "[REDACTED] [REDACTED]",
  ],
  [
    "redacts two tokens separated by a comma",
    `${STATELESS},${FINE_GRAINED}`,
    "[REDACTED],[REDACTED]",
  ],
  [
    "redacts a quoted JSON Authorization header with a short value",
    '{"Authorization": "Bearer shortsecret1", "Accept": "x"}',
    '{"Authorization": "[REDACTED]", "Accept": "x"}',
  ],
  ["redacts glued tokens", `x${STATELESS}y${FINE_GRAINED}`, "x[REDACTED]"],
  ["redacts a token value", `bad token ${OPAQUE} here`, "bad [REDACTED] here"],
  ["redacts a Bearer value", `sent Bearer ${OPAQUE}`, "sent [REDACTED]"],
  ["redacts a Basic value", `sent Basic ${ENCODED}`, "sent [REDACTED]"],
  ["redacts a JWT", `got ${JWT} back`, "got [REDACTED] back"],
  ["redacts an encoded credential prefix", `${ENCODED}==`, "[REDACTED]"],
  [
    "redacts an Authorization line",
    "Authorization: Basic abc\nnext",
    "Authorization: [REDACTED]\nnext",
  ],
  [
    "redacts URL userinfo up to the last @",
    "https://user:pa/ss@host/path and https://u:p@ss@host/x end@z",
    "https://[REDACTED]@host/path and https://[REDACTED]@host/x end@z",
  ],
  [
    "redacts a session secret of no recognisable shape",
    "got synthetic-canary back",
    "got [REDACTED] back",
    ["synthetic-canary"],
  ],
  [
    "redacts a decoded credential whole, longest secret first",
    `a ${DECODED} b`,
    "a [REDACTED] b",
    ["ghs_secretvalue0123456789", DECODED],
  ],
  ["ignores an empty secret", "plain", "plain", [""]],
] satisfies [string, string, string, string[]?][])
  test(`redact ${name}`, () => {
    assert.equal(redact(text, secrets), expected);
  });
