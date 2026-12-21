// The host's writes after an architecture review's report is published: it files the candidates as top-level issues,
// then closes the review issue (ADR 0009 amendment of #896). The issues are built from saved run facts alone and each
// number is saved as soon as its issue exists. Before writing, the writer's existing issues are read and matched by
// footer and title, as the report comment is by its marker, and the review issue's state is read, so a publication
// retry does only what is missing. Private to `coordinator/explore.ts`.
import type { ArchitectureReviewFields } from "../architecture-review-result.ts";
import type { ListedIssue, NewIssue } from "../gh.ts";
import type { ActiveWriterIdentity } from "../writer-session.ts";
import type { ExploreGithub, ExploreRun } from "./progress.ts";
import { candidateBrief, issueTitle } from "./report.ts";
import { errorMessageText } from "../error-output.ts";

// Never `agent:implement`: every candidate is grilled by the operator first.
const CANDIDATE_LABELS = ["needs-triage", "architecture"];

/** A candidate of the saved result and the issue that holds it, null until it is filed. */
export interface CandidateIssue {
  title: string;
  number: number | null;
}

/** What filing reads of a saved run, and the record it keeps in it. */
export interface CandidateRun {
  runId?: string;
  issue: number;
  architectureReview?: boolean;
  history?: unknown[];
  candidateIssues?: CandidateIssue[];
  /** Why candidates are still unfiled and what to do next; absent once every one is filed. */
  candidateFilingError?: string;
  /** Whether the review issue was closed; absent for an ordinary Explore. */
  reviewIssueClosed?: boolean;
  /** Why the review issue is still open though every candidate is filed, and what to do next. */
  reviewCloseError?: string;
}

const reasonOf = (cause: unknown) => errorMessageText(cause);

const remainingStep = (run: CandidateRun) =>
  `Remaining step: run \`explore publish --issue ${run.issue} --run-id ${run.runId}\` with the same --repo and --state-dir.`;

// What the operator reads when filing stops short.
function unfiled(run: CandidateRun, cause: unknown) {
  const records = run.candidateIssues!;
  const missing = records.filter((record) => !record.number);
  return `The report is published on issue #${run.issue}, which stays open, but ${missing.length} of ${records.length} candidates ${missing.length === 1 ? "is" : "are"} not filed: ${missing.map(({ title }) => `"${title}"`).join(", ")} (${reasonOf(cause)}). ${remainingStep(run)}`;
}

// What the operator reads when only the closing is left.
const unclosed = (run: CandidateRun, cause: unknown) =>
  `The report is published and every candidate is filed, but review issue #${run.issue} is still open (${reasonOf(cause)}). ${remainingStep(run)}`;

// The last line of every candidate issue. The format is fixed: the scheduler and the operator search for it.
const candidateFooter = (runId: string, reviewIssue: number) =>
  `Proposed by Explore run ${runId} from architecture review #${reviewIssue}`;

// An issue holds a candidate when it has the candidate's title and a line that is this run's footer.
const holds = (issue: ListedIssue, title: string, footer: string) =>
  issue.title === title &&
  Boolean(issue.body?.split("\n").some((line) => line.trim() === footer));

// The issues of the saved result, in the report's order. Only a review that ended normally saved a result.
function candidateIssuesOf(run: CandidateRun, footer: string): NewIssue[] {
  const saved = run.history?.at(-1) as
    | { result?: ArchitectureReviewFields }
    | undefined;
  return (saved?.result?.candidates ?? []).map((candidate) => ({
    title: issueTitle(candidate.title),
    body: `${candidateBrief(candidate)}\n\n${footer}`,
    labels: CANDIDATE_LABELS,
  }));
}

/**
 * Files every candidate of an architecture review that has no issue yet, once its report is published, then closes the
 * review issue unless it is already closed. A failure is saved in the run, printed and thrown.
 */
export async function fileCandidates({
  run,
  writer,
  github,
  bounded,
  save,
}: {
  run: CandidateRun;
  /** The run's saved writer identity: its issues are read first, and only it may add to them. */
  writer: ActiveWriterIdentity;
  github: Pick<
    ExploreGithub,
    "identity" | "createIssue" | "listIssuesCreatedBy" | "closeIssue"
  > & {
    getIssue: (
      issue: number,
    ) => Promise<{ state?: unknown } | null | undefined>;
  };
  bounded: ExploreRun["bounded"];
  save: () => void;
}) {
  const footer = candidateFooter(run.runId!, run.issue);
  const issues = candidateIssuesOf(run, footer);
  // Only an architecture review files or closes anything. One with no candidate saves an empty list, so a retry knows
  // its filing started.
  if (!run.architectureReview) return;
  const records = (run.candidateIssues ??= issues.map(({ title }) => ({
    title,
    number: null,
  })));
  save();
  // A new write needs the saved writer identity, as a new comment does.
  const assertSavedWriter = () => {
    if (
      github.identity?.mode !== writer.mode ||
      github.identity.login !== writer.login
    )
      throw new Error(
        `Explore publication writer identity changed (saved ${writer.mode} ${writer.login}, current ${github.identity?.mode} ${github.identity?.login}); restore the saved writer identity before retrying`,
      );
  };
  const record = (at: number, number: number) => {
    records[at]!.number = number;
    save();
  };
  const fileMissing = async () => {
    if (records.every(({ number }) => number)) return;
    const existing = await bounded(() =>
      github.listIssuesCreatedBy(writer.login!),
    );
    for (const [at, issue] of issues.entries()) {
      if (records[at]!.number) continue;
      // Two candidates may share a title, so an issue already recorded holds no other.
      const found = existing.find(
        (listed) =>
          holds(listed, issue.title, footer) &&
          !records.some(({ number }) => number === listed.number),
      );
      if (found) {
        record(at, found.number);
        continue;
      }
      assertSavedWriter();
      // oxlint-disable-next-line eslint/no-await-in-loop -- File in the report's order, and stop at the first failure.
      const created = await bounded(() => github.createIssue(issue));
      if (typeof created?.number !== "number")
        throw new Error(
          `GitHub returned no issue number for "${issue.title}"; its filing is unconfirmed`,
        );
      record(at, created.number);
    }
  };
  try {
    await fileMissing();
  } catch (error) {
    run.candidateFilingError = unfiled(run, error);
    save();
    console.error(run.candidateFilingError);
    throw error;
  }
  delete run.candidateFilingError;
  save();
  if (run.reviewIssueClosed) return;
  const close = async () => {
    // An earlier close may have gone unconfirmed, or the operator closed the issue: it is not closed again.
    const issue = await bounded(() => github.getIssue(run.issue));
    if (issue?.state === "closed") return;
    assertSavedWriter();
    const closed = await bounded(() => github.closeIssue(run.issue));
    if (closed?.state !== "closed")
      throw new Error("GitHub did not report the issue as closed");
  };
  try {
    await close();
  } catch (error) {
    run.reviewCloseError = unclosed(run, error);
    save();
    console.error(run.reviewCloseError);
    throw error;
  }
  run.reviewIssueClosed = true;
  delete run.reviewCloseError;
  save();
}
