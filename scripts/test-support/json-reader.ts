import assert from "node:assert/strict";

// Typed JSON reading for tests: `JSON.parse` returns `any`, so a test that
// reads JSON through it needs no cast or allowance entry when it reads through
// these instead. Every result is `unknown`; narrow with `isRecord`, `typeof`
// or `in`.

// One whole JSON document; throws on malformed text.
export const readJson = (text: string): unknown => JSON.parse(text);

// One parsed value per line that is not blank (JSON Lines); throws on a
// malformed line. Blank means JSON whitespace only: `String.trim` would also
// drop a line of NBSP or a BOM, which JSON rejects.
export const readJsonLines = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((line) => !/^[ \t\r]*$/.test(line))
    .map((line) => readJson(line));

// The common record shape: a non-null, non-array object.
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// One whole JSON document that must be a record; throws on malformed text or
// on any other kind of value.
export const readRecord = (text: string): Record<string, unknown> => {
  const value = readJson(text);
  assert.ok(isRecord(value));
  return value;
};
