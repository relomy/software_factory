import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isMissing, readIfPresent } from "./missing-file.ts";

const coded = (code: string) => Object.assign(new Error(code), { code });

test("isMissing is true for ENOENT", () => {
  assert.equal(isMissing(coded("ENOENT")), true);
});

test("isMissing treats ENOTDIR as missing only with the opt-in", () => {
  assert.equal(isMissing(coded("ENOTDIR")), false);
  assert.equal(isMissing(coded("ENOTDIR"), { notADirectory: true }), true);
});

test("isMissing is false for another code, even with the opt-in", () => {
  assert.equal(isMissing(coded("EACCES")), false);
  assert.equal(isMissing(coded("EACCES"), { notADirectory: true }), false);
});

test("isMissing is false for a non-object and for an error with no code", () => {
  assert.equal(isMissing("ENOENT"), false);
  assert.equal(isMissing(null), false);
  assert.equal(isMissing(undefined), false);
  assert.equal(isMissing(new Error("no code")), false);
});

test("readIfPresent reads a file, returns undefined when it is missing and rethrows other errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "missing-file-"));
  const file = join(directory, "a.txt");
  await writeFile(file, "hello");
  assert.equal(await readIfPresent(file), "hello");
  assert.equal(await readIfPresent(join(directory, "none.txt")), undefined);
  await assert.rejects(readIfPresent(directory), { code: "EISDIR" });
  await assert.rejects(readIfPresent(join(file, "child")), {
    code: "ENOTDIR",
  });
  assert.equal(
    await readIfPresent(join(file, "child"), "utf8", { notADirectory: true }),
    undefined
  );
});
