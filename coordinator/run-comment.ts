// The layout of a factory run comment, in one place (coordinator/README.md "Run record"): the marker, the lead, the
// sections the writer supplies, then the run record last, in a collapsed section of its own. A writer supplies content;
// this module owns the `<details>` markup, the model-selection and model-commands sections, the host-path stripping,
// where the record goes and how it is read back. Pure: strings in, strings out.
import { neutralizeMarkers, fenceFor } from "./markers.ts";
import { commandFailed, type ModelCommandsRecord } from "./model-commands.ts";
import type { RunRecord, RunRecordCost } from "./run-record.ts";
import {
  textWithoutAnyHostPath,
  textWithoutHostPaths,
} from "./run-comment/host-paths.ts";
import {
  parseRunRecordBlock,
  renderRunRecordBlock,
} from "./run-comment/record-block.ts";
import { modelSelectionLines } from "./run-comment/model-selection.ts";
import type { ModelSelection } from "./run-comment/model-selection.ts";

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

/** The text with a code fence it left open closed, so it cannot swallow what follows. The closing fence takes the
 * opener's indentation: at a lower one, a fence left open in a list item would end with the item and the closing line
 * would open another. */
export function closeOpenFence(text: string) {
  let open: { indent: string; fence: string } | undefined;
  for (const line of text.split(/\r\n?|\n/u)) {
    const [, indent = "", fence, rest = ""] =
      /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line) ?? [];
    if (!fence) continue;
    if (!open) {
      if (fence[0] === "~" || !rest.includes("`")) open = { indent, fence };
    } else if (fence.startsWith(open.fence) && !rest.trim()) open = undefined;
  }
  return open ? `${text}\n${open.indent}${open.fence}` : text;
}

/** GitHub builds a footnote only where a definition exists, and moves it to the end of the comment. A definition,
 * also in a quote or a list item, gets a backslash; a reference or a `[^\s]` regex stays as written. */
export function neutralizeFootnoteDefinitions(text: string) {
  return text.replaceAll(
    /^((?:[ \t]*(?:>|[-*+]|\d+[.)]))*[ \t]*)\[\^(?=[^\s\]]+\]:)/gmu,
    "$1\\[^",
  );
}

// 950 -> "950", 9500 -> "9.5k", 45000 -> "45k", 1234567 -> "1.2M".
function tokenCount(value: number) {
  const short = (n: number, unit: string, digits: number) =>
    `${n.toFixed(digits).replace(/\.0$/u, "")}${unit}`;
  if (value < 1000) return String(value);
  if (value < 10_000) return short(value / 1000, "k", 1);
  if (value < 999_500) return short(value / 1000, "k", 0);
  return short(value / 1_000_000, "M", 1);
}

/** The run section's token line, from the record's cost: `Tokens: 1.2M in (980k cached) · 45k out · peak context
 * 140k`. Input counts what the model read, cached or not. A run no session reported on says so; a run where only some
 * model phases reported says how many, so the totals do not pass for the whole run. `checks` runs no model, so it is
 * not counted. There is no price. */
export function tokensLine({ run, phases }: RunRecordCost) {
  if (run === "not-reported") return "Tokens: not reported";
  const read = run.input + run.cacheRead + run.cacheWrite;
  const modelPhases = phases.filter(({ name }) => name !== "checks");
  const reported = modelPhases.filter(
    ({ tokens }) => tokens !== "not-reported",
  );
  const partial =
    reported.length < modelPhases.length
      ? ` (${reported.length} of ${modelPhases.length} phases reported)`
      : "";
  return `Tokens: ${tokenCount(read)} in (${tokenCount(run.cacheRead)} cached) · ${tokenCount(run.output)} out · peak context ${tokenCount(run.peakContext)}${partial}`;
}

// 45 -> "45s", 754 -> "12m 34s", 3725 -> "1h 2m 5s".
function duration(seconds: number | null) {
  if (seconds === null) return "not recorded";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours ? `${hours}h ` : ""}${hours || minutes ? `${minutes}m ` : ""}${seconds % 60}s`;
}

/** The run section's time line, from the record: `Queue wait: 45m 0s · Run time: 12m 34s`. */
export function timesLine({
  queuedSeconds,
  runSeconds,
}: Pick<RunRecord, "queuedSeconds" | "runSeconds">) {
  return `Queue wait: ${duration(queuedSeconds)} · Run time: ${duration(runSeconds)}`;
}

/** One line of untrusted text for the visible part of a comment, bounded including its Markdown escapes. */
export function plainCommentLine(text: string, limit: number) {
  const line = textWithoutAnyHostPath(text)
    .replace(/\s+/gu, " ")
    .trim()
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b")
    // An underscore inside a word starts no emphasis, and escaping it would break a link.
    .replace(/[\\`~*![\]|]|(?<!\w)_|_(?!\w)/gu, "\\$&")
    // A heading or list marker at the start would nest in the bullet.
    .replace(/^(\d*)([#+=.)-])/u, "$1\\$2");
  if (line.length <= limit) return line;
  const end = line.lastIndexOf(" ", limit - 1);
  return end < 0 ? "…" : `${line.slice(0, end)}…`;
}

const FAILURES_SHOWN = 5;

// A command the model wrote, as one line the comment can carry: no host path and no tag that closes or opens a section.
// A marker and a fence in it are the fenced block's to neutralise. A mention is left as written: inside a fence it does
// not notify, and a reader copies the command as it ran.
const commandLine = (text: string) =>
  textWithoutHostPaths(text)
    .replace(/\s+/gu, " ")
    .replace(/<(\/?)(details|summary)\b/giu, "<\\$1$2");

/** The model-commands section: the count and the first failing commands, or none for a run whose model ran no commands
 * and whose sessions were all read. A session that could not be read is said so, not left out. */
export function modelCommandsSection(
  records: readonly ModelCommandsRecord[],
): RunCommentSection[] {
  const commands = records.flatMap((record) => record.commands);
  const unavailable = records.filter((record) => record.unavailable).length;
  if (!commands.length && !unavailable) return [];
  const allUnavailable = unavailable === records.length && !commands.length;
  const failures = commands.filter(commandFailed);
  const shown = failures.slice(0, FAILURES_SHOWN).map((entry) => {
    const result =
      entry.exitCode === undefined ? "error" : `exit ${entry.exitCode}`;
    return `${result}: ${commandLine(entry.command)}${entry.commandTruncated ? " [command text cut]" : ""}`;
  });
  const more = failures.length - shown.length;
  const title = allUnavailable
    ? "Model commands: unavailable"
    : `Model commands: ${commands.length}, ${failures.length} failed`;
  const body = [
    ...(shown.length
      ? ["Failing commands:", "", fenced("text", shown.join("\n"))]
      : []),
    ...(more > 0 ? ["", `${more} more failing commands not shown.`] : []),
    ...(records.some((record) => record.partial)
      ? ["", "The session record was only partly readable."]
      : []),
    ...(unavailable
      ? [
          "",
          allUnavailable
            ? "Command record unavailable for this run."
            : "Command record unavailable for part of this run.",
        ]
      : []),
    ...(allUnavailable
      ? []
      : [
          "",
          `The session transcript is kept locally for this run.${
            records.some((record) => record.provider === "claude")
              ? " Commands run by subagents are included when their transcripts sit beside the session file."
              : ""
          }`,
        ]),
  ]
    .join("\n")
    .trim();
  return [collapsed(title, body)];
}

const renderCollapsed = ({ title, body }: { title: string; body: string }) =>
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
      "text" in section ? section.text : renderCollapsed(section),
    ),
    renderCollapsed(collapsed("Run record", renderRunRecordBlock(record))),
  ].join("\n\n");
}

/** The record a comment body carries: the one that ends it, bare (older comments) or in the last collapsed section. */
export function parseRunComment(body: string): { record?: RunRecord } {
  const record = parseRunRecordBlock(body);
  return record ? { record } : {};
}
