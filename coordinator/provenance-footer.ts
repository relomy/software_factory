/**
 * Reads a request issue's provenance footer. This is the only footer parser; its contract:
 *
 * - The footer is the body's last non-blank line, trailing whitespace trimmed and CRLF accepted. Nothing earlier in
 *   the body is read. A null, absent or blank body has no footer.
 * - Entries on that line are separated by ` · `. A hand-typed footer and one factory_ops wrote are read alike.
 * - A model entry is exactly ``Model: `<value>` ``. The value is returned as written; whether it is allowed is
 *   `model-allowlist.ts`'s question.
 * - A second `Model:` entry, or one not in that form, throws. The message never quotes the body.
 * - Every other entry (`Filed by ...`, `Explore prompt: ...`) is left uninterpreted. A reader of another entry adds
 *   a field to this result, with its own rule for bad input, and leaves `model` unchanged.
 *
 * The caller checks the issue's author first: this reads whatever body it is given.
 */
export function readProvenanceFooter(body: string | null | undefined): {
  model: string | undefined;
} {
  // trimEnd also drops the CR of a CRLF body.
  const footer = body?.trimEnd().split("\n").at(-1) ?? "";
  const [entry, ...others] = footer
    .split(" · ")
    .filter((part) => part.trimStart().startsWith("Model:"));
  if (entry === undefined) return { model: undefined };
  if (others.length > 0)
    throw new Error(
      "Duplicate Model: entry in the provenance footer; the footer is malformed"
    );
  const model = /^Model: `([^`]+)`$/u.exec(entry)?.[1];
  if (model === undefined)
    throw new Error(
      "Malformed Model: entry in the provenance footer; expected Model: `provider/model`"
    );
  return { model };
}
