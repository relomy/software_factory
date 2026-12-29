// A parsed JSON value is `unknown` until a reader checks it; this is the check every reader of a JSON object starts with.

/** Whether a parsed JSON value is an object (not null, not an array). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
