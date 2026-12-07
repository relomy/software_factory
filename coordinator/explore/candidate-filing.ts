// The host's filing of an architecture review's candidates as top-level issues (ADR 0009 amendment of #896). The
// issues are built from saved run facts alone, then filed one at a time, so a retry can rebuild the same list and
// match each by its footer and title before writing. Private to `coordinator/explore.ts`.
import type { ArchitectureCandidate } from "../architecture-review-result.ts";
import type { NewIssue } from "../gh.ts";
import type { ExploreGithub, ExploreRun } from "./progress.ts";
import { candidateBrief, issueTitle } from "./report.ts";

// Never `agent:implement`: every candidate is grilled by the operator first.
const CANDIDATE_LABELS = ["needs-triage"];

// The last line of every candidate issue. The format is fixed: the scheduler and the operator search for it.
const candidateFooter = (runId: string, reviewIssue: number) =>
  `Proposed by Explore run ${runId} from architecture review #${reviewIssue}`;

export const candidateIssues = (
  candidates: ArchitectureCandidate[],
  { runId, reviewIssue }: { runId: string; reviewIssue: number }
): NewIssue[] =>
  candidates.map((candidate) => ({
    title: issueTitle(candidate.title),
    body: `${candidateBrief(candidate)}\n\n${candidateFooter(runId, reviewIssue)}`,
    labels: CANDIDATE_LABELS,
  }));

export async function fileCandidates(
  issues: NewIssue[],
  { github, bounded }: { github: ExploreGithub; bounded: ExploreRun["bounded"] }
) {
  for (const issue of issues) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- File in the report's order, and stop at the first failure.
    const created = await bounded(() => github.createIssue(issue));
    if (!created?.number)
      throw new Error(
        `GitHub returned no issue number for "${issue.title}"; its filing is unconfirmed`
      );
  }
}
