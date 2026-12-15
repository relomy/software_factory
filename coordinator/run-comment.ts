// The layout of a factory run comment, in one place (GLOSSARY.md "Run record"): the marker, the lead, the sections the
// writer supplies, then the run record last, in a collapsed section of its own. A writer supplies content; this module
// owns the `<details>` markup, the model-selection section, the host-path stripping, where the record goes and how it
// is read back. Pure: strings in, strings out.
import { neutralizeMarkers, fenceFor } from "./markers.ts";
import type { RunRecord } from "./run-record.ts";
import {
  parseRunRecordBlock,
  renderRunRecordBlock,
  runRecordMarker,
} from "./run-comment/record-block.ts";
import { modelSelectionLines } from "./run-comment/model-selection.ts";
import type { ModelSelection } from "./run-comment/model-selection.ts";

export { runRecordMarker };

/** One part of a comment below its lead: a collapsed section, or plain text a writer shows between sections. */
export type RunCommentSection =
  | { title: string; body: string }
  | { text: string };

/** A collapsed section. */
export const collapsed = (title: string, body: string) => ({ title, body });

/** The model-selection section, or none for a run that recorded no selection. */
export function modelSelectionSection(
  model: ModelSelection,
): RunCommentSection[] {
  const lines = modelSelectionLines(model);
  return lines.length ? [collapsed("Model selection", lines.join("\n"))] : [];
}

/** Text in a fence of its own, which a fence inside it cannot close. A marker in it is neutralised. */
export function fenced(info: string, text: string) {
  const fence = fenceFor(text);
  return `${fence}${info}\n${neutralizeMarkers(text)}\n${fence}`;
}

const details = ({ title, body }: { title: string; body: string }) =>
  `<details>\n<summary>${title}</summary>\n\n${body}\n\n</details>`;

/** The comment: the marker, the lead on the next line, each section after a blank line, then the record, collapsed and
 * last. The lead is the only text above the first collapsed section. */
export function renderRunComment({
  marker,
  lead,
  sections,
  record,
}: {
  marker: string;
  lead: string;
  sections: readonly RunCommentSection[];
  record: RunRecord;
}) {
  return [
    `${marker}\n${lead}`,
    ...sections.map((section) =>
      "text" in section ? section.text : details(section),
    ),
    details(collapsed("Run record", renderRunRecordBlock(record))),
  ].join("\n\n");
}

/** The record a comment body carries: the one that ends it, bare (older comments) or in the last collapsed section. */
export function parseRunComment(body: string): { record?: RunRecord } {
  const record = parseRunRecordBlock(body);
  return record ? { record } : {};
}
