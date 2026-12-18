// The lines of a pull request's diff that an inline comment may name: the right side of each hunk of a file's `patch`.
// Private to `coordinator/gh.ts`.

/** One entry of `GET /pulls/{n}/files`, as far as it is read here (unvalidated JSON). */
export interface GhPullRequestFile {
  filename: string;
  patch?: string | null;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * The right-side line numbers a patch shows: added lines and unchanged context lines, never deleted ones. A missing
 * patch (a binary or too large file) shows none.
 */
export function rightSideLines(patch: string | null | undefined): Set<number> {
  const lines = new Set<number>();
  let next: number | null = null;
  for (const text of (patch ?? "").split("\n")) {
    const header = HUNK_HEADER.exec(text);
    if (header) {
      next = Number(header[1]);
      continue;
    }
    if (
      next === null ||
      text === "" ||
      text.startsWith("\\") ||
      text.startsWith("-")
    )
      continue;
    lines.add(next);
    next += 1;
  }
  return lines;
}

/** The right-side lines of every file, by path. */
export function diffLinesOf(
  files: readonly GhPullRequestFile[],
): Map<string, Set<number>> {
  return new Map(
    files.map(({ filename, patch }) => [filename, rightSideLines(patch)]),
  );
}
