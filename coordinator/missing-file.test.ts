import assert from "node:assert/strict";
import test from "node:test";
import { isMissing } from "./missing-file.ts";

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
