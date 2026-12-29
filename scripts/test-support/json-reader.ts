import assert from "node:assert/strict";

// Typed JSON reading for tests: `JSON.parse` returns `any`, so a test that
// reads JSON through it needs no cast or allowance entry when it reads through
// these instead. `readJson`, `readJsonLines` and `valueAt` return `unknown`;
// narrow with `isRecord`, `typeof` or `in`. `readRecord`, `recordAt`,
// `arrayAt`, `stringAt` and `stringsAt` return a typed value and throw when
// the text or the value at the path has another shape.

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

// The value at a path of object keys and array indexes, or `undefined` when
// any step is missing or not a container. A negative index counts from the end.
export const valueAt = (
  root: unknown,
  ...path: readonly (string | number)[]
): unknown => {
  let current = root;
  for (const key of path) {
    if (typeof key === "number") {
      current = Array.isArray(current) ? current.at(key) : undefined;
    } else {
      current = isRecord(current) ? current[key] : undefined;
    }
  }
  return current;
};

// The record at a path; throws when the value there is not a record.
export const recordAt = (
  root: unknown,
  ...path: readonly (string | number)[]
): Record<string, unknown> => {
  const value = valueAt(root, ...path);
  assert.ok(isRecord(value), `no record at ${path.join(".")}`);
  return value;
};

// The array at a path; throws when the value there is not an array.
export const arrayAt = (
  root: unknown,
  ...path: readonly (string | number)[]
): unknown[] => {
  const value = valueAt(root, ...path);
  assert.ok(Array.isArray(value), `no array at ${path.join(".")}`);
  return value;
};

// The string at a path; throws when the value there is not a string.
export const stringAt = (
  root: unknown,
  ...path: readonly (string | number)[]
): string => {
  const value = valueAt(root, ...path);
  if (typeof value !== "string") assert.fail(`no string at ${path.join(".")}`);
  return value;
};

// The strings of the array at a path; throws when it holds anything else.
export const stringsAt = (
  root: unknown,
  ...path: readonly (string | number)[]
): string[] => {
  const strings: string[] = [];
  for (const item of arrayAt(root, ...path)) {
    if (typeof item !== "string") assert.fail(`no string in ${path.join(".")}`);
    strings.push(item);
  }
  return strings;
};
