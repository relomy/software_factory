// The standards review (ADR 0020) as the review comment shows it: one collapsed section with the verdict in its title,
// or one line saying it did not run. Its text is the model's, so it is redacted, its markers neutralised and its mentions made inert.
import { neutralizeMentions } from "./mentions.ts";
import { homedir } from "node:os";
import { neutralizeMarkers } from "./markers.ts";
import { redact } from "./redaction.ts";

/** What the standards review session left: its verdict and final message, or that it did not run. */
export interface StandardsReviewRecord {
  ran: boolean;
  verdict?: string;
  text?: string;
}

const HOME_DIRECTORY = /\/(?:Users|home)\/[^/\s]+|\/root(?![\w.-])/gu;
// A scratch directory of the host (`/tmp`, macOS's `/var/folders`), with whatever path follows it.
const TEMP_DIRECTORY = /\/(?:private\/)?(?:tmp|var\/folders)(?:\/\S*)?/gu;

function shown(text: string) {
  const withoutHome = homedir() ? text.replaceAll(homedir(), "~") : text;
  return neutralizeMentions(
    neutralizeMarkers(
      redact(withoutHome, [])
        .replaceAll(HOME_DIRECTORY, "~")
        .replaceAll(TEMP_DIRECTORY, "<tmp>")
        .replaceAll(/<(\/?\s*(?:details|summary)\b)/giu, "<\\$1"),
    ),
  );
}

export function standardsReviewSection(record: StandardsReviewRecord) {
  if (!record.ran)
    return "The standards review did not run, so nothing in this run checked the change against `CODING_STANDARDS.md`.";
  return [
    "<details>",
    `<summary>Standards review: ${record.verdict ?? "no verdict"}</summary>`,
    "",
    shown(record.text ?? ""),
    "",
    "</details>",
  ].join("\n");
}
