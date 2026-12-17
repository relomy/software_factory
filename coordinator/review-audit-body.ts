// The pull request body lines that mark something as not verified, and whether the audit settles them. Each such line
// is a probe target: a risk probed by a recorded command, or a `couldNotRun` row naming the barrier.

const UNVERIFIED_LINE = /\b(?:not verified|unverified|assumed|untested)\b/iu;
const MARKER_WORDS = new Set([
  "verified",
  "unverified",
  "assumed",
  "untested",
  // Filler that carries no meaning where short words count.
  "the",
  "and",
  "for",
  "are",
  "was",
  "not",
]);

// The significant words of a text: lowercase, four characters or more, the marker words left out.
const wordsOf = (text: string, shortest = 4) =>
  new Set(
    (
      text
        .toLowerCase()
        .match(new RegExp(`[a-z][a-z0-9]{${shortest - 1},}`, "gu")) ?? []
    ).filter((word) => !MARKER_WORDS.has(word)),
  );

/** The body lines marked not verified, assumed, unverified or untested that none of the `settlers` texts (the rows that
 * count: a risk with a recorded probe, a `couldNotRun` row with a barrier) covers by sharing at least half of the
 * line's words. */
export function unsettledBodyLines(
  body: string | undefined,
  settlers: readonly string[],
): string[] {
  return (body ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => UNVERIFIED_LINE.test(line))
    .filter((line) => {
      // A line with no word of four letters ("Unverified: the UI.") is read by its shorter words, and a line with
      // none at all is settled by any settler.
      const shortest = wordsOf(line).size > 0 ? 4 : 2;
      const wanted = wordsOf(line, shortest);
      return !settlers.some((settler) => {
        if (wanted.size === 0) return true;
        const have = wordsOf(settler, shortest);
        return (
          [...wanted].filter((word) => have.has(word)).length * 2 >= wanted.size
        );
      });
    });
}
