import { errorMessageText } from "./error-output.ts";
import { neutralizeMentions } from "./mentions.ts";
// Pull request text the coordinator renders instead of detects. The model writes a title and three plain strings, one
// per template heading (`prSummary`, `prEvidence`, `prMergeDanger`); the coordinator writes the headings, in order,
// and normalizes what it safely can (a multi-line title keeps its first line, a leftover issue-closing directive
// line is stripped), so the heading, ordering and closing-directive rules hold by construction. What normalization
// cannot fix is an error message, which the runner sends back to the model once (the correction turn) and which the
// engine turns into the `invalid-pr-text` end if it survives. Closure comes only from the coordinator's own footer.

/** A model's parsed result block. Its pull request text fields are `prTitle`, `prSummary`, `prEvidence` and
 * `prMergeDanger`; every one is model-written and untrusted. */
export type PullRequestTextFields = Record<string, unknown>;

/** The text of a pull request as the coordinator will publish it, and what it changed on the way. */
export interface RenderedPullRequestText {
  prTitle?: string;
  prBody: string;
  /** What the coordinator normalized, one line each, so the run record can say it happened. */
  normalizations: string[];
}

const SECTIONS = [
  { field: "prSummary", heading: "Summary" },
  { field: "prEvidence", heading: "Evidence" },
  { field: "prMergeDanger", heading: "Merge Danger" },
] as const;

/** The result fields that hold the three template sections, in the order the body renders them. */
export const PULL_REQUEST_SECTION_FIELDS = SECTIONS.map(({ field }) => field);

const CLOSING_DIRECTIVE =
  /^[ \t]*(?:clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))[ \t]+(?:#[0-9]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+)(?:\s|$)/iu;
const TEMPLATE_HEADING = /^[ \t]*## (?:Summary|Evidence|Merge Danger)[ \t]*$/iu;
const OPENING_FENCE = /^ {0,3}(`{3,})[^`]*$/u;
const CLOSING_FENCE = /^ {0,3}(`{3,})[ \t]*$/u;
const MARKER = /<!--[ \t]*software-factory-/iu;

function nonEmptyText(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Result requires a non-empty ${field}`);
  return value;
}

/** Whether the lines hold a backtick fence that is opened, has a non-blank content line and is closed by a fence at
 * least as long (CommonMark); an unclosed fence would swallow the rest of the body on GitHub. */
function hasClosedNonEmptyFence(lines: string[]) {
  let openLength = 0;
  let hasContent = false;
  for (const line of lines) {
    if (!openLength) {
      openLength = OPENING_FENCE.exec(line)?.[1]?.length ?? 0;
      hasContent = false;
      continue;
    }
    const closeLength = CLOSING_FENCE.exec(line)?.[1]?.length ?? 0;
    if (closeLength >= openLength) {
      if (hasContent) return true;
      openLength = 0;
    } else if (line.trim()) hasContent = true;
  }
  return false;
}

function renderSection(
  value: unknown,
  { field, heading }: (typeof SECTIONS)[number],
  normalizations: string[],
) {
  const text = nonEmptyText(value, field);
  if (MARKER.test(text))
    throw new Error(
      `${field} cannot contain coordinator-owned factory markers`,
    );
  let lines = text.split(/\r?\n/u);
  // A model that repeats its own section's heading wrote the template literally; the coordinator's heading replaces it.
  const first = lines.findIndex((line) => line.trim());
  if (
    first !== -1 &&
    new RegExp(`^## ${heading}$`, "iu").test(lines[first]!.trim())
  ) {
    lines = lines.slice(first + 1);
    normalizations.push(`${field}: dropped its own leading heading`);
  }
  if (lines.some((line) => TEMPLATE_HEADING.test(line)))
    throw new Error(
      `${field} cannot contain a "## Summary", "## Evidence" or "## Merge Danger" heading; the coordinator writes them`,
    );
  const kept = lines.filter((line) => {
    if (!CLOSING_DIRECTIVE.test(line)) return true;
    normalizations.push(
      `${field}: stripped the issue-closing directive "${line.trim()}"`,
    );
    return false;
  });
  const body = kept.join("\n").trim();
  if (!body)
    throw new Error(
      lines.some((line) => CLOSING_DIRECTIVE.test(line))
        ? `Result requires a non-empty ${field} after its issue-closing directives were removed`
        : `Result requires a non-empty ${field}`,
    );
  if (field === "prSummary" && !hasClosedNonEmptyFence(kept))
    throw new Error(
      "prSummary requires a fenced sketch (a ``` block of pseudocode, a call tree, a file tree, a diff or Mermaid, chosen by the template's guidance), closed by a matching fence and not empty; none was found",
    );
  return body;
}

/** Renders the body, and with `title` the single-line title, or throws the first rule the text breaks. A review has
 * no title of its own (the implementation owns it), so it passes `title: false` and a stray `prTitle` is ignored. */
export function renderPullRequestText(
  value: PullRequestTextFields,
  { title }: { title: boolean },
): RenderedPullRequestText {
  const normalizations: string[] = [];
  let prTitle: string | undefined;
  if (title) {
    const written = nonEmptyText(value.prTitle, "prTitle").trim();
    const [firstLine = ""] = written.split(/\r?\n/u);
    prTitle = firstLine.trim();
    if (prTitle !== written)
      normalizations.push("prTitle: kept its first line only");
  }
  const sections = SECTIONS.map((section) => {
    const body = neutralizeMentions(
      renderSection(value[section.field], section, normalizations),
    );
    return `## ${section.heading}\n\n${body}\n`;
  });
  return {
    ...(prTitle === undefined ? {} : { prTitle }),
    prBody: sections.join("\n"),
    normalizations,
  };
}

/** The `prTextNormalizations` field of a normalized result: present only when the coordinator changed something. */
export function normalizationsField(normalizations: string[]) {
  return normalizations.length ? { prTextNormalizations: normalizations } : {};
}

/** Whether a review's result block carries any pull request text field. A reviewer whose body is unchanged omits all. */
export function carriesReviewText(value: PullRequestTextFields) {
  return SECTIONS.some(({ field }) => value[field] !== undefined);
}

/** The error text for the pull request text in a model's parsed `output`, or undefined when no text is needed or it
 * renders. `required` is whether the run publishes; `committed` is whether the phase made a commit (a reviewer that
 * changed the branch must update the body). The runner uses this to decide on the correction turn; the engine renders
 * the same fields again when it normalizes the result. */
export function pullRequestTextProblem(
  phase: string,
  output: PullRequestTextFields,
  { required, committed }: { required: boolean; committed: boolean },
) {
  if (phase === "implementation")
    return output.result === "implemented" && required
      ? renderingError(output, true)
      : undefined;
  if (phase !== "review" || output.result !== "reviewed") return undefined;
  if (carriesReviewText(output)) return renderingError(output, false);
  return required && committed
    ? "Result requires prSummary, prEvidence and prMergeDanger: the review changed the branch, so it must update the pull request text"
    : undefined;
}

function renderingError(output: PullRequestTextFields, title: boolean) {
  try {
    renderPullRequestText(output, { title });
    return undefined;
  } catch (error) {
    return errorMessageText(error);
  }
}
