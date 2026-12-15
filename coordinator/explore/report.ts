// Retention of Explore experiment evidence and rendering of the saved report. The report text is replayed by `explore
// publish`, so its format is fixed. Private to `coordinator/explore.ts`.
import { withoutHostPaths } from "../resolved-model-observation.ts";
import { join } from "node:path";
import { lstatSync } from "node:fs";
import { writePrivate } from "../private-files.ts";
import {
  type ExploreContext,
  exploreContextReport,
} from "../explore-context.ts";
import type {
  ArchitectureCandidate,
  ArchitectureReviewFields,
} from "../architecture-review-result.ts";
import { fenceFor, neutralizeMarkers } from "../markers.ts";
import type { CheckKind, Verdict } from "../result-shape.ts";
import { composeRunRecord, renderRunRecordBlock } from "../run-record.ts";

const EXPLORE_SECTIONS = {
  question: "Question and scope",
  reproduction: "Reproduction: expected and observed",
  findings: "Findings and evidence",
  competingExplanations: "Competing explanations",
  solutions: "Potential solutions and regression risks",
  nextAction: "Recommended next action",
  limitations: "Limitations and omitted context",
  conclusion: "Qualified conclusion",
};

interface ExploreExperiment {
  name: string;
  condition: string;
  commands: string;
  changes: string;
  expected: string;
  observed: string;
  artifacts: string[];
}

interface ExploreCheck {
  kind: CheckKind;
  command: string;
  settles: string;
  question: string;
}

interface ExploreOutput extends ArchitectureReviewFields {
  [section: string]: unknown;
  verdict?: Verdict;
  verdictReason?: string;
  keyPoints?: string[];
  checksNotRun?: ExploreCheck[];
  baseline: string;
  experiments: ExploreExperiment[];
  missingEvidence: string;
  unavailableArtifacts?: string[];
}

// Quoting the first word keeps text from reading as a filed candidate's footer, however it is spaced or cased.
const unfooted = (text: string) =>
  text.replaceAll(/proposed(?=\s+by\s+explore\s+run)/giu, '"$&"');
// An architecture review's text must not forge a factory marker or a candidate footer, or open or close a wrapper
// around the report or a filed issue.
const inert = (text: string) =>
  unfooted(neutralizeMarkers(text)).replaceAll(
    /<(?=\/?(?:details|summary)\b)/giu,
    "&lt;",
  );
// A title or list entry stays on its own line, so it cannot start a heading.
const singleLine = (text: string) => text.replaceAll(/\s+/gu, " ").trim();
const oneLine = (text: string) => inert(singleLine(text));
// A filed issue's title. GitHub shows it as plain text, where the escapes for markup would show as written.
export const issueTitle = (text: string) => unfooted(singleLine(text));

// A multi-line section, with a code fence it left open closed so it cannot swallow the rest of the report.
function block(text: string) {
  let open: string | undefined;
  for (const line of text.split(/\r\n?|\n/u)) {
    const [, fence, rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line) ?? [];
    if (!fence) continue;
    if (!open) {
      if (fence[0] === "~" || !rest.includes("`")) open = fence;
    } else if (fence.startsWith(open) && !rest.trim()) open = undefined;
  }
  return inert(open ? `${text}\n${open}` : text);
}

// Text in a fence of its own, which a fence inside it cannot close. A marker in it is neutralised.
const fenced = (info: string, text: string) => {
  const fence = fenceFor(text);
  return `${fence}${info}\n${neutralizeMarkers(text)}\n${fence}`;
};

// A collapsed section.
const collapsed = (title: string, body: string) =>
  `<details>\n<summary>${title}</summary>\n\n${body}\n\n</details>`;

// What a reader sees first: the verdict, its reason and the key points. An architecture review has none. A report cut
// short by the deadline shows no verdict, whatever its draft held.
function lead(output: ExploreOutput, partial: boolean) {
  if (!output.verdict) return "";
  const verdict = partial ? "none (partial)" : output.verdict;
  return [
    `**Verdict: ${verdict}**${output.verdictReason ? ` — ${oneLine(output.verdictReason)}` : ""}`,
    ...(output.keyPoints ?? []).map((point) => `- ${oneLine(point)}`),
  ].join("\n\n");
}

// The checks Explore could not run, collapsed, for the operator or a triage job to run. Empty when there are none.
function checksSection(checks: ExploreCheck[] | undefined) {
  if (!checks?.length) return "";
  return `\n\n${collapsed(
    "Checks for the operator",
    checks
      .map(
        (check, at) =>
          `#### ${at + 1}. ${oneLine(check.kind)}\n\n${fenced("text", check.command)}\n\nSettles: ${oneLine(check.settles)}\n\nAnswers: ${oneLine(check.question)}`,
      )
      .join("\n\n"),
  )}`;
}

// A candidate's brief without its title: what the report shows under its heading, and the body of its filed issue.
export const candidateBrief = (candidate: ArchitectureCandidate) =>
  [
    "**Problem and evidence**",
    block(candidate.problemAndEvidence),
    ...candidate.options.flatMap(({ option, tradeOffs }, at) => [
      `**Option ${at + 1}**`,
      block(option),
      "Trade-offs:",
      block(tradeOffs),
    ]),
    "**Open questions**",
    block(candidate.openQuestions),
  ].join("\n\n");

// The sections only an architecture review has; empty for a result without its members.
function reviewSections({
  candidates,
  areasExamined,
}: ArchitectureReviewFields) {
  const briefs = candidates?.map(
    (candidate, index) =>
      `#### ${index + 1}. ${oneLine(candidate.title)}\n\n${candidateBrief(candidate)}`,
  );
  return (
    (briefs
      ? `\n\n### Proposed candidates\n\n${briefs.join("\n\n") || "None proposed."}`
      : "") +
    (areasExamined
      ? `\n\n### Areas examined\n\n${areasExamined.map((area) => `- ${oneLine(area)}`).join("\n")}`
      : "")
  );
}

interface ExploreReportState {
  writerIdentity?: unknown;
  modelObservations?: unknown[];
  linkedContext: unknown;
  experimentalEvidence?: string;
  explorePromptNote?: string;
}

interface ExploreReportOptions {
  modelSelection?: { provider: string; model: string } | null;
  modelSelectionSource?: string;
}

interface ExploreReportInputs {
  state: ExploreReportState;
  options: ExploreReportOptions;
  directory: string;
  id: string;
  head: string;
  evidenceDirectory: string;
}

export function createExploreReports({
  state,
  options,
  directory,
  id,
  head,
  evidenceDirectory,
}: ExploreReportInputs) {
  const retainExperiments = (output: ExploreOutput) => {
    output.unavailableArtifacts = [
      ...new Set(
        output.experiments.flatMap((experiment) => experiment.artifacts),
      ),
    ].filter((name) => {
      const parts = name.split("/");
      if (
        parts.some((part) => !part || part === "." || part === "..") ||
        name.includes("\\")
      )
        return true;
      try {
        let path = evidenceDirectory;
        if (!lstatSync(path).isDirectory()) return true;
        for (const [index, part] of parts.entries()) {
          path = join(path, part);
          const entry = lstatSync(path);
          if (
            index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()
          )
            return true;
        }
        return false;
      } catch {
        return true;
      }
    });
    state.experimentalEvidence = join(
      directory,
      "evidence",
      id,
      "experiments.json",
    );
    writePrivate(
      state.experimentalEvidence,
      JSON.stringify(
        {
          startingCommit: head,
          baseline: output.baseline,
          experiments: output.experiments,
          missingEvidence: output.missingEvidence,
          unavailableArtifacts: output.unavailableArtifacts,
        },
        null,
        2,
      ),
    );
    return output;
  };
  // Present only when the request footer's prompt could not be used.
  // The run record, composed from the saved record as it stands when the report is rendered, last and collapsed.
  const recordBlock = () =>
    `\n\n${collapsed("Run record", renderRunRecordBlock(composeRunRecord({ ...state, kind: "explore" })))}`;
  // The run header, collapsed below the lead.
  const runDetails = (heading: string) =>
    collapsed(
      "Run",
      `${heading}\n\nRun: ${id}\nStarting revision: ${head}\nWriter: ${JSON.stringify(state.writerIdentity)}${state.explorePromptNote ? `\n\n> **Note:** ${state.explorePromptNote}` : ""}`,
    );
  // The requested model and what each phase observed, without the host path of a session.
  const modelDetails = () =>
    options.modelSelection
      ? collapsed(
          "Model selection",
          `Requested model: ${options.modelSelection.provider} / ${options.modelSelection.model}${options.modelSelectionSource ? ` (${options.modelSelectionSource})` : ""}\nResolved model observations: ${JSON.stringify(state.modelObservations?.length ? state.modelObservations.map(withoutHostPaths) : "unknown")}`,
        )
      : "";
  const renderReport = (
    output: ExploreOutput,
    heading: string,
    partial = false,
  ) => {
    const summary = lead(output, partial);
    const model = modelDetails();
    // The host's own record of the verdict, on a normal end only; model text cannot forge it (`neutralizeMarkers`).
    const marker =
      output.verdict && !partial
        ? `<!-- software-factory-explore-verdict:${output.verdict} -->\n`
        : "";
    const body =
      Object.entries(EXPLORE_SECTIONS)
        .map(
          ([key, title]) =>
            `### ${title}\n\n${block(String(output[key]))}${key === "findings" ? reviewSections(output) : ""}${key === "conclusion" ? `\n\nEvidence qualification: ${block(String(output.missingEvidence))}${output.unavailableArtifacts?.length ? `\n\nMissing or unavailable material artifacts: ${output.unavailableArtifacts.map(oneLine).join(", ")}. Conclusions relying on these artifacts remain unverified; inline observations alone are retained.` : ""}` : ""}`,
        )
        .join("\n\n") +
      `\n\n### Baseline and experimental observations\n\n${block(output.baseline)}\n\nTemporary changes are disposable investigation work, not a delivered fix.\n\n` +
      (output.experiments.length
        ? output.experiments
            .map(
              (experiment) =>
                `#### ${oneLine(experiment.name)}\n\nCondition: ${block(experiment.condition)}\n\nCommands:\n\n${fenced("text", experiment.commands)}\n\nChanges and relevant snippets (including reverted changes):\n\n${fenced("diff", experiment.changes)}\n\nExpected: ${block(experiment.expected)}\n\nObserved: ${block(experiment.observed)}\n\nSupplementary private artifacts: ${experiment.artifacts.map(oneLine).join(", ") || "None"}`,
            )
            .join("\n\n")
        : "No material modified conditions were tested.") +
      exploreContextReport(state.linkedContext as ExploreContext);
    return (
      `<!-- software-factory-explore:${id} -->\n` +
      (summary ? `${marker}${summary}` : `## Explore: ${heading}`) +
      `\n\n${runDetails(heading)}\n\n${model}${model ? "\n\n" : ""}` +
      collapsed(summary ? "Full write-up" : "Report", body) +
      checksSection(output.checksNotRun) +
      recordBlock()
    );
  };
  const renderDeadlineReport = (draft: ExploreOutput | undefined) => {
    if (draft)
      return renderReport(draft, "PARTIAL — deadline-terminated", true);
    const model = modelDetails();
    return (
      `<!-- software-factory-explore:${id} -->\n## Explore: failure — deadline-terminated\n\n${runDetails("failure — deadline-terminated")}\n\n${model}${model ? "\n\n" : ""}No usable partial report was saved before the overall deadline. Investigation stopped; no findings or conclusion are established.\n\n` +
      collapsed(
        "Linked context",
        exploreContextReport(state.linkedContext as ExploreContext),
      ) +
      recordBlock()
    );
  };
  return { retainExperiments, renderReport, renderDeadlineReport };
}
