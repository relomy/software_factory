// What a 403 adds to a failure's reason: GitHub's own words, with credentials redacted and the whole bounded.
import assert from "node:assert/strict";
import test from "node:test";
import { forbiddenDetail } from "./writer-failure.ts";

const detail = (githubMessage: string, secrets: readonly string[] = []) =>
  forbiddenDetail(
    { status: 403, githubMessage },
    ["api", "repos/o/r/issues/1"],
    secrets,
  );

// Synthetic, never issued. A stateless installation token is JWT-like after its prefix: `-` and an inner `.`.
const STATELESS = "ghs_abcdefghij0123456789-tail.more_part";
const FINE_GRAINED = "github_pat_11ABCDEFG0abcdefghij_klmnopqrst";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
const OPAQUE = "v1.abcDEF123456789ghiJKL0";

for (const [name, message, expected, secrets = []] of [
  [
    "keeps ordinary prose that says token",
    "Your personal access token is expired",
    "Your personal access token is expired",
  ],
  [
    "keeps prose after Basic and Bearer",
    "Basic authentication and Bearer schemes are refused",
    "Basic authentication and Bearer schemes are refused",
  ],
  ["redacts a token value", `bad token ${OPAQUE} here`, "bad [redacted] here"],
  ["redacts a Bearer value", `sent Bearer ${OPAQUE}`, "sent [redacted]"],
  [
    "redacts a Basic value",
    "sent Basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0",
    "sent [redacted]",
  ],
  ["redacts a JWT", `got ${JWT} back`, "got [redacted] back"],
  ["redacts a github_pat_", `got ${FINE_GRAINED}.`, "got [redacted]."],
  [
    "redacts a stateless token whole, tail included",
    `got ${STATELESS}.`,
    "got [redacted].",
  ],
  [
    "redacts a session secret of no recognisable shape",
    "got synthetic-writer-canary back",
    "got [redacted] back",
    ["synthetic-writer-canary"],
  ],
  [
    "turns control characters and newlines into spaces",
    "one\r\ntwo\u0000\tthree\u007f",
    "one two three",
  ],
  [
    "keeps GitHub's text out of the reason's separator",
    "denied; retry; later",
    "denied, retry, later",
  ],
] satisfies [string, string, string, string[]?][])
  test(`403 detail ${name}`, () => {
    assert.equal(
      detail(message, secrets),
      `GET repos/o/r/issues/1; message: ${expected}`,
    );
  });

test("403 detail is bounded as a whole, not per part", () => {
  const out = forbiddenDetail(
    {
      status: 403,
      githubMessage: "m".repeat(1000),
      documentationUrl: `https://docs.github.com/${"d".repeat(1000)}`,
    },
    ["api", `repos/o/r/${"e".repeat(1000)}`],
    [],
  );
  assert.equal(out.length, 500);
});

test("403 detail is empty for any other status", () => {
  assert.equal(
    forbiddenDetail(
      { status: 404, githubMessage: "Not Found" },
      ["api", "repos/o/r"],
      [],
    ),
    "",
  );
});
