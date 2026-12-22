import assert from "node:assert/strict";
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
