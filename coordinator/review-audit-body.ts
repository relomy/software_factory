// The pull request body lines that mark something as not verified, and whether the audit settles them. Each such line
// is a probe target: a risk probed by a recorded command, or a `couldNotRun` row naming the barrier.

const UNVERIFIED_LINE = /\b(?:not verified|unverified|assumed|untested)\b/iu;
const MARKER_WORDS = new Set(["verified", "unverified", "assumed", "untested"]);

// The significant words of a text: lowercase, four characters or more, the marker words left out.
const wordsOf = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[a-z][a-z0-9]{3,}/gu) ?? []).filter(
      (word) => !MARKER_WORDS.has(word),
    ),
  );

/** The body lines marked not verified, assumed, unverified or untested that none of the `settlers` texts (the rows that
 * count: a risk with a recorded probe, a `couldNotRun` row with a barrier) covers by sharing at least half of the
 * line's words. */
export function unsettledBodyLines(
  body: string | undefined,
  settlers: readonly string[],
): string[] {
  const settled = settlers.map(wordsOf);
  return (body ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => UNVERIFIED_LINE.test(line))
    .filter((line) => {
      const wanted = wordsOf(line);
      return (
        wanted.size === 0 ||
        !settled.some(
          (have) =>
            [...wanted].filter((word) => have.has(word)).length * 2 >=
            wanted.size,
        )
      );
    });
}
