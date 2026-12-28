import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectExplorePrompt } from "./explore-prompt-selection.ts";
import { errorMessageText } from "./error-output.ts";
import { summarizeIssue } from "./issue-details.ts";
import { renderIssueImages, type IssueImages } from "./issue-images.ts";
import {
  EXPLORATION_NULL_MEMBERS,
  phaseResultSchema,
} from "./result-schema.ts";

// The task a prompt is built for, and the phase context it reads: only the fields the templates use.
interface PromptTask {
  id: string;
  title?: string | null;
  request?: string | null;
  input: {
    issue?: unknown;
    linkedContext?: unknown;
    head?: string;
    comments?: unknown[];
    images?: IssueImages;
  };
}

interface PromptContext {
  draftDirectory?: string;
  evidenceDirectory?: string;
  reviewBase?: string;
  startingCommit?: string;
  currentHead?: string;
  discussion?: unknown[];
  findings?: unknown[];
  pullRequest?: { title?: string; body?: string };
  browserValidation?: string;
  // The standards review session's final message, or the notice that none is available; set by the runner.
  standardsReview?: string;
  noBrowserNotice?: string;
  setupRan?: boolean;
  // A pull request review: the review is `pr-review.md`, one page. Any other review starts with `implement-review-list.md`.
  prReview?: boolean;
  // A merge conflict (`update-branch`): the pull request's text and what the model is asked to resolve.
  conflict?: {
    title: string;
    description: string;
    baseBranch: string;
    branch: string;
    files: string[];
    history: { pullRequest: string; base: string };
  };
}

type PromptArguments = Record<string, string | null | undefined>;

// A prompt as `buildPhasePrompt` returns it: the template file, its text and the arguments it references.
interface BuiltPrompt {
  phase: string;
  promptFile: string;
  template: string;
  arguments: PromptArguments;
  /** Whether the exploration prompt chosen is the architecture review's: the one answer, from the selection. */
  architectureReview: boolean;
  /** Every argument the phase could give, referenced or not: the follow-up turns of a review fill their own prompts
   * from it. Absent from a prompt that has no follow-up. */
  followUp?: PromptArguments;
}

// Finds the provider's native session record for a session id.
type SessionFinder = (sessionId: string) => Promise<unknown>;

const PROMPT_DIRECTORY = join(
  dirname(fileURLToPath(import.meta.url)),
  "prompts",
);
// The one place that defines what the Report step means for the factory. Change it here if the operator
// decides otherwise (maps Sandcastle's {{CLOSE_TASK_COMMAND}}).
export const CLOSE_STEP =
  "Record your summary in the `summary` of your result. The coordinator posts the issue report.";

// The shared `/pr` template tells human authors to write a closing keyword; in a factory run the coordinator's footer
// owns closure, so the model gets this sentence in its place. Throws if the template's sentence changes, so an edit
// to it cannot silently hand the closing keyword back to the model.
const HUMAN_CLOSING_SENTENCE =
  "When mentioning an issue, use `Fixes #N`, `Closes #N` or `Resolves #N` if this pull request completes it. Use `Refs #N` or `Part of #N` for a non-closing reference.";
export const FACTORY_CLOSING_SENTENCE =
  "The coordinator adds this pull request's closing reference to its footer. When mentioning another issue, use `Refs #N` or `Part of #N`.";

// The sketch examples cost about a fifth of a review prompt and most runs need only the rule, so the prompt carries
// the template's headings and the "smallest view" rule with this list of views in their place.
const SKETCH_VIEWS =
  "Views to choose from: pseudocode for logic, a call tree for runtime control flow, a component tree for UI structure, a shallow file tree for file responsibility or a broad refactor, Mermaid for component interaction or data flow, a `diff` when the point is what changes and the surrounding shape already exists, or the whole block when most of it is new.";

export function factoryPrTemplate(template: string): string {
  if (!template.includes(HUMAN_CLOSING_SENTENCE))
    throw new Error(
      "pr-template.md no longer carries the closing-keyword sentence factoryPrTemplate replaces",
    );
  const examples = template.indexOf("\n- Show logic or an algorithm");
  const guidance = template.indexOf("#### Guidance");
  if (examples === -1 || guidance < examples)
    throw new Error(
      "pr-template.md no longer has the sketch examples factoryPrTemplate drops",
    );
  return (
    template.slice(0, examples) +
    `\n\n${SKETCH_VIEWS}\n\n` +
    template.slice(guidance)
  )
    .replace(/^<!--[\s\S]*?-->\n\n/u, "")
    .replace(HUMAN_CLOSING_SENTENCE, FACTORY_CLOSING_SENTENCE);
}

// The setup and hook rules `implementation.md` and `correction.md` share, from one file so the two cannot differ.
export const WORKSPACE_RULES_FILE = "workspace-rules.md";

const SETUP_RAN_NOTICE =
  "The host already ran this repository's setup in the workspace, so do not re-run dependency installs.";

const PHASES = new Set([
  "implementation",
  "correction",
  "review",
  "exploration",
  "conflict",
]);

function hasLinkedReferences(linkedContext: unknown): boolean {
  const references = (
    linkedContext as { references?: unknown } | null | undefined
  )?.references;
  return Array.isArray(references) && references.length > 0;
}

const quoted = (names: readonly string[]) =>
  names.map((name) => `\`${name}\``).join(", ");

// The sentence that names every member the exploration schema requires, read from `phaseResultSchema("exploration")`
// so the prompt cannot drift from it, and says which of them this variant sends as null.
export function explorationResultMembers(architectureReview: boolean): string {
  const report = (
    phaseResultSchema("exploration")?.properties as
      | Record<string, { anyOf?: { required?: string[] }[] }>
      | undefined
  )?.report;
  const required = report?.anyOf?.[0]?.required;
  if (!required) throw new Error("The exploration schema has no report branch");
  const nulls = architectureReview
    ? EXPLORATION_NULL_MEMBERS.review
    : EXPLORATION_NULL_MEMBERS.ordinary;
  return `The report has exactly these members, all required and no others: ${quoted(required)}. ${
    architectureReview
      ? "This is an architecture review"
      : "This is an ordinary Explore"
  }, so ${quoted(nulls)} must each be present with the value \`null\`.`;
}

// The follow-up prompts of a review's later turns, filled in by the runner (the resumed turn is not a Sandcastle prompt
// file). A pull request review (ADR 0019) and the implement run's review (ADR 0021) each have their own.
export async function prReviewFollowUp(
  name:
    | "pr-review-list"
    | "pr-review-settle"
    | "pr-review-fix"
    | "pr-review-fix-description"
    | "pr-review-repair"
    | "pr-review-retake"
    | "implement-review-check"
    | "implement-review-findings"
    | "implement-review-fix",
  {
    confirmedFindings,
    suspicions,
    checks,
    findings,
    values = {},
  }: {
    confirmedFindings?: string;
    suspicions?: string;
    checks?: readonly string[] | null;
    // The failing checks' output, for the repair turn.
    findings?: string;
    // The other arguments the implement run's follow-ups name: `baseCommit`, `currentPrTitle`, `currentPrBody`,
    // `browserValidation`, `prTemplate` and `standardsReview`; the pull request review's fix prompt that offers the
    // description takes `prTemplate` too.
    values?: Record<string, string | null | undefined>;
  } = {},
) {
  const text = await readFile(join(PROMPT_DIRECTORY, `${name}.md`), "utf8");
  // One pass over the template, so text a placeholder is filled with is never read as a placeholder.
  const filled: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, value ?? ""]),
    ),
    confirmedFindings: confirmedFindings ?? "",
    suspicions: suspicions ?? "",
    checks: (checks ?? []).map((check) => `- ${check}`).join("\n"),
    // Check output cannot close the block it is shown in.
    findings: (findings ?? "").replace(
      /<\/check-output\s*>/giu,
      "<\\/check-output>",
    ),
  };
  return text
    .trimEnd()
    .replace(/\{\{(\w+)\}\}/gu, (placeholder, key: string) =>
      Object.hasOwn(filled, key) ? filled[key]! : placeholder,
    );
}

/** What the model is told when the pull request text in its fix reply cannot be used: the coordinator's own wording. */
export const descriptionCorrectionPrompt = (reason: string) =>
  `The pull request text in your reply could not be used: ${reason}. Give your reply again as one \`<factory-result>\` block, with the same outcomes and with prSummary, prEvidence and prMergeDanger as plain strings (no headings or issue-closing directives; the coordinator writes the template headings), or all three \`null\`. Do not repeat the task or make new changes.`;

// What the review is given in place of the standards review when that session produced nothing usable.
export const NO_STANDARDS_REVIEW = "No standards review is available.";

const NO_STANDARDS_FILE_NOTICE =
  "This repository has no `CODING_STANDARDS.md`. Only steps 2, 5 and 6 apply, and the verdict is `Standards: PASS`.";

const SCREENSHOTS_LATER_NOTICE =
  'This run\'s browser review takes the screenshots after this session and judges them. Report a rule about screenshots as "judged later in this run". Still judge everything else those rules ask of the diff, such as fixture data for a changed UI state.';

/** The standards review session's prompt (ADR 0020): its template, and the two arguments it references. */
export async function buildStandardsReviewPrompt(
  baseCommit: string | undefined,
  hasStandards: boolean,
  screenshotsLater = false,
): Promise<BuiltPrompt> {
  const promptFile = join(PROMPT_DIRECTORY, "standards-review.md");
  return {
    phase: "standards-review",
    promptFile,
    template: await readFile(promptFile, "utf8"),
    arguments: {
      baseCommit,
      // With no standards file there are no rules to judge, so only the first notice applies.
      repositoryNotice: !hasStandards
        ? NO_STANDARDS_FILE_NOTICE
        : screenshotsLater
          ? SCREENSHOTS_LATER_NOTICE
          : "",
    },
    architectureReview: false,
  };
}

// Phase prompts are Sandcastle native prompt files. The runner hands `promptFile` and `promptArgs`
// to Sandcastle, which substitutes {{name}} once and never expands or executes argument text
// (validated model-free in native-templating.test.ts). Only arguments the template references are passed.
export async function buildPhasePrompt(
  phase: string,
  task: PromptTask,
  context: PromptContext,
  checks?: string[] | null,
) {
  if (!PHASES.has(phase))
    throw new Error(`No prompt template for phase ${phase}`);
  const available: PromptArguments = {
    taskId: task.id,
    draftDirectory: context.draftDirectory ?? "",
    evidenceDirectory: context.evidenceDirectory ?? "",
    title: task.title ?? "Untitled",
    issueDetails: JSON.stringify(summarizeIssue(task.input.issue)),
    linkedContext: JSON.stringify(task.input.linkedContext ?? {}),
    // A PR-head review compares against the merge-base with the PR's target branch (`reviewBase`); the
    // starting commit there is the PR head itself, which would make every range empty.
    baseCommit:
      (phase === "review" ? context.reviewBase : undefined) ??
      context.startingCommit ??
      task.input.head,
    currentCommit: context.currentHead,
    request: task.request,
    // Empty for an issue without images, so its prompt is unchanged.
    issueImages: renderIssueImages(task.input.images),
    discussion:
      [...(task.input.comments ?? []), ...(context.discussion ?? [])]
        .map(
          (answer) =>
            `- ${typeof answer === "string" ? answer : JSON.stringify(answer)}`,
        )
        .join("\n") || "No further discussion recorded.",
    checks: (checks ?? []).map((check) => `- ${check}`).join("\n"),
    closeStep: CLOSE_STEP,
    findings: (context.findings ?? [])
      .map((finding) => `- ${finding}`)
      .join("\n"),
    prTemplate: ["implementation", "review"].includes(phase)
      ? factoryPrTemplate(
          await readFile(join(PROMPT_DIRECTORY, "pr-template.md"), "utf8"),
        )
      : undefined,
    standardsReview: context.standardsReview ?? "",
    currentPrTitle: context.pullRequest?.title ?? "",
    currentPrBody: context.pullRequest?.body ?? "",
    // Empty unless the runner opted this review into browser validation (browser-review-runner.ts).
    browserValidation: context.browserValidation ?? "",
    // Empty unless the repository is on the browser allowlist (browser-review-runner.ts).
    noBrowserNotice: context.noBrowserNotice ?? "",
    // Empty unless the target's setup ran in this run's sandbox (explore/investigation.ts).
    setupNotice: context.setupRan ? SETUP_RAN_NOTICE : "",
    workspaceRules: ["implementation", "correction"].includes(phase)
      ? (
          await readFile(join(PROMPT_DIRECTORY, WORKSPACE_RULES_FILE), "utf8")
        ).trimEnd()
      : undefined,
    baseBranch: context.conflict?.baseBranch,
    branch: context.conflict?.branch,
    pullRequestTitle: context.conflict?.title,
    pullRequestDescription: context.conflict?.description,
    conflictedFiles: context.conflict?.files
      .map((file) => `- ${file}`)
      .join("\n"),
    pullRequestHistory: context.conflict?.history.pullRequest || "(none)",
    baseHistory: context.conflict?.history.base || "(none)",
    // Present only when the run has the input the paragraph is about (linked references, a draft directory).
    linkedContextSection: hasLinkedReferences(task.input.linkedContext)
      ? (
          await readFile(
            join(PROMPT_DIRECTORY, "exploration-linked-context.md"),
            "utf8",
          )
        )
          .trimEnd()
          .replace("{{linkedContext}}", () =>
            JSON.stringify(task.input.linkedContext),
          )
      : "",
    draftSection: context.draftDirectory
      ? (
          await readFile(
            join(PROMPT_DIRECTORY, "exploration-drafts.md"),
            "utf8",
          )
        )
          .trimEnd()
          .replace("{{draftDirectory}}", () => context.draftDirectory!)
      : "",
  };
  const promptName =
    phase === "exploration"
      ? selectExplorePrompt(task.input.issue).prompt
      : phase === "review"
        ? context.prReview
          ? "pr-review"
          : "implement-review-list"
        : phase;
  const architectureReview = promptName === "architecture-review";
  const promptFile = join(PROMPT_DIRECTORY, `${promptName}.md`);
  const template = await readFile(promptFile, "utf8");
  const referenced = new Set(
    [...template.matchAll(/\{\{\s*(\w+)\s*\}\}/gu)].map((match) => match[1]!),
  );
  if (phase === "exploration")
    available.resultMembers = explorationResultMembers(architectureReview);
  const args: PromptArguments = {};
  for (const key of referenced) {
    if (!Object.hasOwn(available, key))
      throw new Error(`Prompt template references unknown argument ${key}`);
    args[key] = available[key];
  }
  return {
    phase,
    promptFile,
    template,
    arguments: args,
    architectureReview,
    followUp: available,
  };
}

// One line of a provider session record: a message, or a wrapper that carries it as `message` or `payload`.
interface SessionMessage {
  role?: string;
  content?: string | { text?: unknown }[];
}

interface SessionEntry extends SessionMessage {
  message?: SessionMessage;
  payload?: SessionMessage;
}

function nativeUserInputs(jsonl: string) {
  const texts: string[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let entry: SessionEntry | null | undefined;
    try {
      entry = JSON.parse(line) as SessionEntry | null;
    } catch {
      continue;
    }
    const payload = entry?.message ?? entry?.payload ?? entry;
    if (payload?.role !== "user") continue;
    if (typeof payload.content === "string") {
      texts.push(payload.content);
      continue;
    }
    if (!Array.isArray(payload.content)) continue;
    for (const part of payload.content)
      if (typeof part?.text === "string") texts.push(part.text);
  }
  return texts;
}

// Prefer the native provider session record when it is attributable through the session id and its user
// input contains the verbatim request; otherwise retain the template and verbatim arguments and say so.
export async function capturePromptEvidence({
  built,
  sessionId,
  findSession,
}: {
  built: BuiltPrompt;
  sessionId?: string | null;
  findSession: SessionFinder;
}) {
  const fallback = (reason: string) => ({
    form: "template-and-arguments",
    template: built.template,
    arguments: built.arguments,
    nativeUnavailableReason: reason,
  });
  if (!sessionId)
    return fallback("no provider session id was returned for this attempt");
  let found: { path?: string } | null | undefined;
  try {
    found = (await findSession(sessionId)) as typeof found;
  } catch (error) {
    return fallback(`native session lookup failed: ${errorMessageText(error)}`);
  }
  if (!found?.path)
    return fallback(`native session ${sessionId} was not found`);
  let text;
  try {
    text = await readFile(found.path, "utf8");
  } catch (error) {
    return fallback(
      `native session record was unreadable: ${errorMessageText(error)}`,
    );
  }
  const request = built.arguments.request;
  if (
    typeof request !== "string" ||
    !nativeUserInputs(text).some((input) => input.includes(request))
  ) {
    return fallback(
      "native session record did not contain the task request as user input",
    );
  }
  return {
    form: "native-session",
    sessionId,
    sessionPath: found.path,
    userInputIncludesRequest: true,
  };
}

export function unavailablePromptEvidence(reason: string) {
  return { form: "unavailable", reason };
}
