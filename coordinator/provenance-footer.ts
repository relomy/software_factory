/**
 * Reads a request issue's provenance footer. This is the only footer parser; its contract:
 *
 * - The footer is the body's last non-blank line, trailing whitespace trimmed and CRLF accepted. Nothing earlier in
 *   the body is read. A null, absent or blank body has no footer.
 * - Entries on that line are separated by ` · `. A hand-typed footer and one factory_ops wrote are read alike.
 * - A model entry is exactly ``Model: `<value>` ``. The value is returned as written; whether it is allowed is
 *   `model-allowlist.ts`'s question.
 * - A second `Model:` entry, or one not in that form, throws. The message never quotes the body.
 * - An Explore prompt entry is exactly ``Explore prompt: `<name>` ``, read by `readExplorePromptEntry`, which never
 *   throws: prompt selection must not fail on a bad `Model:` entry, whose refusal belongs to `request-model.ts`.
 * - A Filed by entry is exactly ``Filed by factory_ops job `<name>` ``, read by `hasFiledByEntry`, which never throws.
 *   Only that question is asked of it: the name is not returned.
 * - Every other entry is left uninterpreted. A reader of another entry has its own rule for bad
 *   input and leaves the others unchanged.
 *
 * The caller checks the issue's author first: this reads whatever body it is given.
 */
export function readProvenanceFooter(body: string | null | undefined): {
  model: string | undefined;
} {
  const [entry, ...others] = footerEntries(body, "Model:");
  if (entry === undefined) return { model: undefined };
  if (others.length > 0)
    throw new Error(
      "Duplicate Model: entry in the provenance footer; the footer is malformed",
    );
  const model = /^Model: `([^`]+)`$/u.exec(entry)?.[1];
  if (model === undefined)
    throw new Error(
      "Malformed Model: entry in the provenance footer; expected Model: `provider/model`",
    );
  return { model };
}

/**
 * The footer's `Explore prompt:` entry, under the contract above: `undefined` when there is none, `null` when it is
 * repeated or not in its form, otherwise the name as written. Whether a prompt has that name is
 * `explore-prompt-selection.ts`'s question.
 */
export function readExplorePromptEntry(
  body: string | null | undefined,
): string | null | undefined {
  const [entry, ...others] = footerEntries(body, "Explore prompt:");
  if (entry === undefined) return undefined;
  if (others.length > 0) return null;
  return /^Explore prompt: `([^`]+)`$/u.exec(entry)?.[1] ?? null;
}

/**
 * Whether the footer carries a ``Filed by factory_ops job `<name>` `` entry, exactly in that form. Like
 * `readExplorePromptEntry` it never throws.
 */
export function hasFiledByEntry(body: string | null | undefined): boolean {
  return footerEntries(body, "Filed by").some((entry) =>
    /^Filed by factory_ops job `[^`]+`$/u.test(entry),
  );
}

// The footer line's entries that start with `label`.
function footerEntries(body: string | null | undefined, label: string) {
  // trimEnd also drops the CR of a CRLF body.
  const footer = body?.trimEnd().split("\n").at(-1) ?? "";
  return footer
    .split(" · ")
    .filter((part) => part.trimStart().startsWith(label));
}
