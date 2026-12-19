import { createHash } from "node:crypto";
import type { FetchIssue } from "./cli-dependencies.ts";
import type { IssueImages } from "./issue-images.ts";

// The fields of an issue the task reads: `FetchIssue`'s result (`issue-fetcher.ts`), the REST issue with its trusted comments.
interface CapturedIssue {
  title: string;
  body?: string | null;
  comments?: (string | { body?: string | null })[] | null;
  url?: string;
  images?: IssueImages;
}

export async function taskFromIssue(
  {
    repo,
    issue,
    noWriters = false,
  }: { repo: string; issue: number | undefined; noWriters?: boolean },
  {
    fetchIssue,
    inputsDirectory,
  }: {
    fetchIssue?: FetchIssue;
    /** The run's inputs folder for the task `id`; a read that is given none downloads no images. */
    inputsDirectory?: (id: string) => string;
  },
) {
  if (!fetchIssue) throw new Error("An issue fetch adapter is required");
  const number = Number(issue);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error("Issue number must be positive");
  const id = issueTaskId(repo.replaceAll("/", "-"), number, { noWriters });
  const captured = (await fetchIssue(repo, number, {
    inputsDirectory: inputsDirectory?.(id),
  })) as CapturedIssue;
  // GitHub numbers issues and pull requests in one sequence; `run --issue` implements an issue, so a pull
  // request number is refused before any state, writer or runner exists.
  if (isPullRequest(captured))
    throw new Error(
      `#${number} is a pull request, not an issue; run --issue implements an issue (review a pull request with --review-pr)`,
    );
  return {
    id,
    title: captured.title,
    request: captured.body ?? "",
    input: {
      head: "",
      comments: (captured.comments ?? []).map((comment) =>
        typeof comment === "string" ? comment : (comment.body ?? ""),
      ),
      ...(captured.images ? { images: captured.images } : {}),
    },
  };
}

export function issueTaskId(
  repo: string,
  issue: number | undefined,
  { noWriters = false }: { noWriters?: boolean } = {},
): string {
  const number = Number(issue);
  const normalized =
    `github-${repo.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-issue-${number}${noWriters ? "-dry" : ""}`.replace(
      /-+/g,
      "-",
    );
  if (normalized.length <= 64) return normalized;
  const hash = createHash("sha256")
    .update(repo.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const tail = `-issue-${number}${noWriters ? "-dry" : ""}`;
  return `${normalized.slice(0, 64 - hash.length - tail.length - 1)}-${hash}${tail}`;
}

// The issue endpoint also resolves a pull request number; its URL names the kind.
function isPullRequest(captured: CapturedIssue | null | undefined): boolean {
  return /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/u.test(
    captured?.url ?? "",
  );
}
