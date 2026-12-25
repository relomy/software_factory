// The production issue fetch adapter, as the engine's `FetchIssue`: the issue and its comments through the REST API,
// which gives every author's `author_association` (`gh issue view` gives none for the issue itself), kept to the text
// of trusted authors. An issue written by anyone else is refused, and comments written by anyone else are dropped and
// reported by author (`trusted-text.ts`). What it returns is `unknown`; `taskFromIssue` reads the issue's fields and
// refuses what is missing.
import type { FetchIssue, Gh } from "./cli-dependencies.ts";
import { downloadIssueImages } from "./issue-images.ts";
import {
  assertTrustedRequestAuthor,
  readTrusted,
  restAuthor,
  type RestEntry,
  type TrustPolicy,
} from "./trusted-text.ts";

interface RestIssue extends RestEntry {
  html_url?: string;
  body?: string | null;
}

export const issueFetcher =
  (
    run: Gh,
    {
      trust,
      report,
      operation = "read issue",
      images,
    }: {
      /** The run's own identity, resolved when the issue is read. */
      trust: () => Promise<TrustPolicy>;
      /** Where the drop is reported; the run's output by default. */
      report?: (line: string) => void;
      /** The label the issue read carries, so a failure names it and a caller can tell its own read apart. */
      operation?: "read issue" | "read source issue";
      /**
       * Downloads the images of the issue body into the run's inputs folder, for a read that names one. The `fetch`
       * carries no credential: the token stays in `run`, which reads the issue's rendered HTML (`issue-images.ts`).
       */
      images?: { fetch: typeof globalThis.fetch };
    },
  ): FetchIssue =>
  async (repo, issue, { inputsDirectory } = {}) => {
    const read = JSON.parse(
      await run(["api", `repos/${repo}/issues/${issue}`], {
        operation,
      }),
    ) as RestIssue;
    const pages = JSON.parse(
      await run(
        [
          "api",
          `repos/${repo}/issues/${issue}/comments`,
          "--paginate",
          "--slurp",
        ],
        { operation: "read issue comments" },
      ),
    ) as unknown[][];
    const policy = await trust();
    const isPullRequest = /\/pull\/\d+$/u.test(read.html_url ?? "");
    const target = `${isPullRequest ? "pull request" : "issue"} #${issue}`;
    assertTrustedRequestAuthor(target, restAuthor(read), policy);
    const kept = readTrusted(
      target,
      pages.flat() as RestIssue[],
      policy,
      report,
    );
    const downloaded =
      images &&
      inputsDirectory &&
      !isPullRequest &&
      typeof read.body === "string"
        ? await downloadIssueImages({
            body: read.body,
            // The documented `body_html` of the `application/vnd.github.html+json` media type of "Get an issue"
            // (https://docs.github.com/en/rest/issues/issues#get-an-issue); `issue-images.ts` names what it relies on.
            readHtml: async (signal) =>
              (
                JSON.parse(
                  await run(
                    [
                      "api",
                      "-H",
                      "Accept: application/vnd.github.html+json",
                      `repos/${repo}/issues/${issue}`,
                    ],
                    { operation: "read issue images", signal },
                  ),
                ) as { body_html?: string }
              ).body_html ?? "",
            directory: inputsDirectory,
            fetch: images.fetch,
          })
        : undefined;
    return {
      ...read,
      url: read.html_url,
      comments: kept,
      ...(downloaded ? { images: downloaded } : {}),
    };
  };
