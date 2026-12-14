import assert from "node:assert/strict";
import test from "node:test";
import { createOutputTail } from "./push-output.ts";

// Synthetic shape of a stateless installation token: ghs_<appid>_<header>.<payload>.<signature>.
const SEGMENTS = [
  "eyJhbGciOiJSUzI1NiJ9",
  "Zml4dHVyZS1wYXlsb2FkLW5vdC1hLXJlYWwtdG9rZW4",
  "c2ln-bmF0dXJl_Zml4dHVyZQ",
];
const STATELESS = `ghs_123456_${SEGMENTS.join(".")}`;

function redact(text: string) {
  const tail = createOutputTail();
  tail.retain(Buffer.from(text));
  return tail.redacted([]);
}

test("a stateless installation token is redacted whole", () => {
  assert.equal(redact(`token ${STATELESS}`), "token [REDACTED]");
});

test("a sentence period after a stateless token is kept", () => {
  assert.equal(
    redact(`leaked ${STATELESS}. Next.`),
    "leaked [REDACTED]. Next.",
  );
});

test("a URL path after a stateless token is kept", () => {
  assert.equal(
    redact(`https://x:${STATELESS}/owner/repo.git`),
    "https://x:[REDACTED]/owner/repo.git",
  );
});

test("a token ending the line leaves the next line alone", () => {
  assert.equal(redact(`${STATELESS}\nnext.line`), "[REDACTED]\nnext.line");
});

test("every documented prefix keeps being redacted", () => {
  for (const prefix of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"])
    assert.equal(
      redact(`a ${prefix}AbCdEfGhIjKlMnOpQrStUvWz0123 b`),
      "a [REDACTED] b",
    );
});

test("the retained UTF-8 tail stays within the byte limit", () => {
  const output = redact(`é${"x".repeat(8191)}`);
  assert.ok(Buffer.byteLength(output) <= 8192);
});

test("URL userinfo is redacted up to the last @ in the URL", () => {
  assert.equal(
    redact(
      "fatal: https://user:pa/ss@host/path and https://u:p@ss@host/x end@z",
    ),
    "fatal: https://[REDACTED]@host/path and https://[REDACTED]@host/x end@z",
  );
});
