// Typed JSON reading for tests: `JSON.parse` returns `any`, so a test that
// reads JSON through it needs no cast or allowance entry when it reads through
// these instead. Both results are `unknown`; narrow with `isRecord`, `typeof`
// or `in`.

const parseJson = (text: string): unknown => JSON.parse(text);

// One parsed value per line that is not blank (JSON Lines); throws on a
// malformed line. Blank means JSON whitespace only: `String.trim` would also
// drop a line of NBSP or a BOM, which JSON rejects.
export const readJsonLines = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((line) => !/^[ \t\r]*$/.test(line))
    .map(parseJson);

// The common record shape: a non-null, non-array object.
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
