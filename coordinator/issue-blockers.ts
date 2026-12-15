// The open native blockers of an issue (GitHub's "blocked by" relationship), read for run admission. The list endpoint
// is read and filtered on `state`: `issue_dependencies_summary.blocked_by` lags a newly added blocker, so it is not used.
import type { Gh } from "./cli-dependencies.ts";

/** The open blockers of an issue as references (`#910`, or `owner/repo#5` in another repository); a failed read rejects. */
export type FetchOpenBlockers = (
  repo: string,
  issue: number,
) => Promise<string[]>;

interface RestBlocker {
  number?: unknown;
  state?: unknown;
  repository_url?: unknown;
}

export const openBlockersReader =
  (run: Gh): FetchOpenBlockers =>
  async (repo, issue) => {
    const pages = JSON.parse(
      await run(
        [
          "api",
          `repos/${repo}/issues/${issue}/dependencies/blocked_by`,
          "--paginate",
          "--slurp",
        ],
        { operation: "read issue blockers" },
      ),
    ) as unknown;
    if (!Array.isArray(pages)) throw new Error("Unreadable blockers response");
    const blockers = (pages as unknown[]).flatMap((page) => {
      if (!Array.isArray(page)) throw new Error("Unreadable blockers response");
      return page as RestBlocker[];
    });
    return blockers
      .filter((blocker) => {
        if (!Number.isSafeInteger(blocker?.number))
          throw new Error("Unreadable blockers response");
        return blocker.state === "open";
      })
      .map((blocker) => {
        const owner = /\/repos\/([^/]+\/[^/]+)$/u.exec(
          String(blocker.repository_url ?? ""),
        )?.[1];
        return owner && owner.toLowerCase() !== repo.toLowerCase()
          ? `${owner}#${blocker.number}`
          : `#${blocker.number}`;
      });
  };
