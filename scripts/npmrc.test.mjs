import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("npm prevents npx from installing missing packages", async () => {
  const npmrc = await readFile(new URL("../.npmrc", import.meta.url), "utf8");

  assert.match(npmrc, /^yes=false\s*$/m);
});
