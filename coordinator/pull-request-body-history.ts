// The pull request body a replay shows the review (docs/coordinator/review-replay.md "Pinned heads"): the body as it
// stood before the pinned commit, never today's, which describes the final code.

/** One entry of the body's edit history: when it was made, by whom and the body text it left. */
export interface BodyEdit {
  createdAt: string;
  editor: string | null;
  body: string;
}

/** `current`: today's body (no pinned head). `as-of-head`: the body before the pinned commit. `none`: no earlier body. */
export type BodySource = "current" | "as-of-head" | "none";

export interface BodyAsOfHead {
  body: string;
  source: Exclude<BodySource, "current">;
}

/** A login without the `[bot]` suffix REST gives an app's account (`app[bot]`); GraphQL edit editors omit it (`app`). */
const loginOf = (login: string) => login.replace(/\[bot\]$/u, "");

/**
 * The body before `commitDate`. `edits` are the body's edits (any order); `createdAt` is when the pull request was
 * opened and `author` who opened it. A pull request opened after the commit had no body before it. The body before the
 * commit is the text left by the latest edit made before it, when that edit was the author's; a pull request never
 * edited keeps today's body, which is its first. Anything else (the original body of an edited pull request, an edit
 * by someone else) is not known: `none`, an empty body. Edits made at the same instant are told apart by author: the
 * author's edit is the one chosen, whatever order the API listed them in (the original body and a later edit can share
 * a timestamp to the second).
 */
export function bodyAsOfHead({
  commitDate,
  createdAt,
  author,
  currentBody,
  edits,
}: {
  commitDate: string;
  createdAt: string;
  author: string | null;
  currentBody: string;
  edits: readonly BodyEdit[];
}): BodyAsOfHead {
  const cutoff = Date.parse(commitDate);
  if (!(Date.parse(createdAt) < cutoff)) return { body: "", source: "none" };
  if (!edits.length) return { body: currentBody, source: "as-of-head" };
  if (author === null) return { body: "", source: "none" };
  const byAuthor = (edit: BodyEdit) =>
    edit.editor !== null && loginOf(edit.editor) === loginOf(author) ? 1 : 0;
  const before = edits
    .filter((edit) => Date.parse(edit.createdAt) < cutoff)
    .sort(
      (a, b) =>
        Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
        byAuthor(b) - byAuthor(a),
    )[0];
  if (!before || !byAuthor(before)) return { body: "", source: "none" };
  return { body: before.body, source: "as-of-head" };
}
