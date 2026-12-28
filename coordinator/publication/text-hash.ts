// How the factory knows a pull request's text is still its own (ADR 0019): whenever the coordinator writes the text, it
// also writes a hash of it into the footer, as an HTML comment after the run marker. The text is everything before the
// run marker, without the Review screenshots block, with line endings normalised and trailing space trimmed. Private to
// the publication module: `coordinator/publication.ts` re-exports `isFactoryText` and `withTextHash`.

import { createHash } from "node:crypto";
import { splitAtRunMarker } from "./pull-request-body.ts";
import { withoutReviewScreenshotsBlock } from "./review-screenshots-block.ts";

const HASH_LINE =
  /^<!-- software-factory-text:sha256:([0-9a-f]{64}) -->[ \t]*\r?\n/gmu;

function hashOf(text: string) {
  const normalised = withoutReviewScreenshotsBlock(text)
    .replaceAll("\r\n", "\n")
    .trimEnd();
  return createHash("sha256").update(normalised).digest("hex");
}

/** Whether the pull request's text is the factory's own: its footer carries a hash and the text still has it. */
export function isFactoryText(body: string | undefined) {
  const split = body === undefined ? undefined : splitAtRunMarker(body);
  if (!split) return false;
  const recorded = [...split.footer.matchAll(HASH_LINE)].at(0)?.[1];
  return recorded !== undefined && recorded === hashOf(split.text);
}

/** `body` with the hash of its text written after the run marker, replacing any hash the footer had. A body with no run
 * marker is returned as it is. */
export function withTextHash(body: string) {
  const split = splitAtRunMarker(body);
  if (!split) return body;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const footer = split.footer.replaceAll(HASH_LINE, "");
  const at = split.markerLine.length;
  const rest = footer.slice(at).replace(/^\r?\n/u, "");
  return `${split.text}${footer.slice(0, at)}${eol}<!-- software-factory-text:sha256:${hashOf(split.text)} -->${eol}${rest}`;
}
