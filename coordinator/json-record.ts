// A parsed JSON value is `unknown` until a reader checks it; this is the check every reader of a JSON object starts with.

/** Whether a parsed JSON value is an object (not null, not an array). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a field is absent or of the given primitive type: the check a reader makes of a field an older record may lack. */
export const isOptional = (
  value: unknown,
  type: "string" | "number",
): boolean => value === undefined || typeof value === type;

/** Whether a field is absent or text. */
export const isOptionalString = (value: unknown): boolean =>
  isOptional(value, "string");

/** Whether a field is absent or an object (not null, not an array). */
export const isOptionalObject = (value: unknown): boolean =>
  value === undefined || isRecord(value);

/** Whether a field is absent or an array. */
export const isOptionalArray = (value: unknown): boolean =>
  value === undefined || Array.isArray(value);
