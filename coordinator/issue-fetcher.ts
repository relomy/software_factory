// The production issue fetch adapter: `gh issue view` as the engine's `FetchIssue`. What it returns is `unknown`;
// `taskFromIssue` reads the issue's fields and refuses what is missing.
import type { FetchIssue, Gh } from "./cli-dependencies.ts";

export const issueFetcher =
  (run: Gh): FetchIssue =>
  async (repo, issue) => {
    const fetched: unknown = JSON.parse(
      await run([
        "issue",
        "view",
        String(issue),
        "--repo",
        repo,
        "--json",
        "title,body,comments,url",
      ])
    );
    return fetched;
  };
