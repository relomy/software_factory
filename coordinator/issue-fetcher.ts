// The production issue fetch adapter, as the engine's `FetchIssue`: the issue and its comments through the REST API,
// which gives every author's `author_association` (`gh issue view` gives none for the issue itself), kept to the text
// of trusted authors. An issue written by anyone else is refused, and comments written by anyone else are dropped and
// reported by author (`trusted-text.ts`). What it returns is `unknown`; `taskFromIssue` reads the issue's fields and
// refuses what is missing.
import type { FetchIssue, Gh } from "./cli-dependencies.ts";
import {
  assertTrustedRequestAuthor,
  keepTrusted,
  reportDropped,
  restAuthor,
  type TrustPolicy,
} from "./trusted-text.ts";

interface RestIssue {
  html_url?: string;
  user?: { login?: string | null } | null;
  author_association?: string | null;
}

export const issueFetcher =
  (
    run: Gh,
    {
      trust,
      report,
    }: {
      /** The run's own identity, resolved when the issue is read. */
      trust: () => Promise<TrustPolicy>;
      /** Where the drop is reported; the run's output by default. */
      report?: (line: string) => void;
    }
  ): FetchIssue =>
  async (repo, issue) => {
    const read = JSON.parse(
      await run(["api", `repos/${repo}/issues/${issue}`], {
        operation: "read issue",
      })
    ) as RestIssue;
    const pages = JSON.parse(
      await run(
        [
          "api",
          `repos/${repo}/issues/${issue}/comments`,
          "--paginate",
          "--slurp",
        ],
        { operation: "read issue comments" }
      )
    ) as unknown[][];
    const policy = await trust();
    const isPullRequest = /\/pull\/\d+$/u.test(read.html_url ?? "");
    const target = `${isPullRequest ? "pull request" : "issue"} #${issue}`;
    assertTrustedRequestAuthor(target, restAuthor(read), policy);
    const { kept, dropped } = keepTrusted(
      pages.flat() as RestIssue[],
      restAuthor,
      policy
    );
    reportDropped(target, dropped, report);
    return { ...read, url: read.html_url, comments: kept };
  };
