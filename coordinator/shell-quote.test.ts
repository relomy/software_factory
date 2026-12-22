import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { shellQuote } from "./shell-quote.ts";

test("shellQuote wraps text so the shell reads it back unchanged", () => {
  assert.equal(shellQuote(""), "''");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(shellQuote("'"), `''\\'''`);
  assert.equal(
    shellQuote('$(x); `y` | & > * \\ " \n'),
    "'$(x); `y` | & > * \\ \" \n'",
  );
});

test("shellQuote text reaches a real shell as one unchanged argument", () => {
  for (const text of ["", "a b", "it's", "'", '$(x); `y` | & > * \\ " \n']) {
    const result = spawnSync(
      "/bin/sh",
      ["-c", `printf %s ${shellQuote(text)}`],
      {
        encoding: "utf8",
      },
    );
    assert.equal(result.stdout, text);
  }
});
