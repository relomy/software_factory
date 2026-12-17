// What a 403 adds to a failure's reason: GitHub's own words, control characters flattened and the whole bounded.
import assert from "node:assert/strict";
import test from "node:test";
import { forbiddenDetail } from "./writer-failure.ts";

const detail = (githubMessage: string) =>
  forbiddenDetail(
    { status: 403, githubMessage },
    ["api", "repos/o/r/issues/1"],
    [],
  );

for (const [name, message, expected] of [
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
] satisfies [string, string, string][])
  test(`403 detail ${name}`, () => {
    assert.equal(
      detail(message),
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

test("403 detail redacts a session secret of no recognisable shape", () => {
  const secret = "hunter2-not-a-token-shape";
  const out = forbiddenDetail(
    { status: 403, githubMessage: `bad credential ${secret} here` },
    ["api", "repos/o/r"],
    [secret],
  );
  assert.ok(!out.includes(secret));
  assert.ok(out.includes("[REDACTED]"));
});
