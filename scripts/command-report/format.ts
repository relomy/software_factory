// The figures as both of the command report's outputs write them.

export function duration(seconds: number | null): string {
  if (seconds === null) return "not recorded";
  if (seconds < 60)
    return `${seconds.toFixed(seconds < 10 && seconds > 0 ? 1 : 0)} s`;
  return seconds < 3600
    ? `${(seconds / 60).toFixed(1)} min`
    : `${(seconds / 3600).toFixed(2)} h`;
}

/** A share of run time, to a tenth of a percent. */
export const share = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : "not recorded";
