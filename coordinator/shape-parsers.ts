// The small parsers the boundary checks are built from (the saved run when it is loaded, a phase runner's result when
// it returns). A parser returns what it checked, typed, or throws a `ShapeError` naming where the value is wrong; the
// boundary turns that into a refusal that names the task or the phase.

export type Fields = Record<string, unknown>;
export type Parse<T> = (value: unknown, at: string) => T;

// What a parser throws; the callers turn it into a refusal that names the task.
export class ShapeError extends Error {}

export function fail(at: string, expected: string): never {
  throw new ShapeError(`${at} must be ${expected}`);
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const text: Parse<string> = (value, at) =>
  typeof value === "string" ? value : fail(at, "a string");

export const flag: Parse<boolean> = (value, at) =>
  typeof value === "boolean" ? value : fail(at, "a boolean");

export const count: Parse<number> = (value, at) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : fail(at, "a non-negative integer");

export const fields: Parse<Fields> = (value, at) =>
  isFields(value) ? value : fail(at, "an object");

// The elements are parsed one by one, so the array is typed by what its parser returns.
export function list<T>(value: unknown, at: string, parse: Parse<T>): T[] {
  if (!Array.isArray(value)) return fail(at, "an array");
  const items: readonly unknown[] = value;
  return items.map((item, index) => parse(item, `${at}[${index}]`));
}

export const anything: Parse<unknown> = (value) => value;

// The checked fields over everything else the record holds. The unchecked remainder is kept as the record has it (so
// the on-disk format is unchanged) and typed `unknown`, which no code can use without checking it first. A record type
// that is open this way takes a new field of an event or an attempt; one that is not (`history`, `reviewedHeads`) is
// only ever written whole.
export function open<T extends object>(record: Fields, checked: T): Fields & T {
  return { ...record, ...checked };
}
