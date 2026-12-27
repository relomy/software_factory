// The medians of the run report.

export const NOT_RECORDED = "not recorded";

/** The median of the runs that recorded a value, in seconds, and how many recorded none. */
export interface MedianTime {
  median: number | "not-recorded";
  missing: number;
}

// `values` holds one entry per run. A record written before the times were kept (#1072) has no such field.
export function medianTime(values: (number | null | undefined)[]): MedianTime {
  const known = values
    .filter((value) => typeof value === "number")
    .sort((a, b) => a - b);
  // The one or two middle values.
  const middle = known.slice(
    Math.ceil(known.length / 2) - 1,
    Math.floor(known.length / 2) + 1,
  );
  return {
    median: known.length
      ? middle.reduce((sum, value) => sum + value, 0) / middle.length
      : "not-recorded",
    missing: values.length - known.length,
  };
}
