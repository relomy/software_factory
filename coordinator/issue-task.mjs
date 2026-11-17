import { createHash } from "node:crypto";

export async function taskFromIssue(
  { repo, issue, noWriters = false },
  { fetchIssue }
) {
  if (!fetchIssue) throw new Error("An issue fetch adapter is required");
  const number = Number(issue);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error("Issue number must be positive");
  const captured = await fetchIssue(repo, number);
  // GitHub numbers issues and pull requests in one sequence; `run --issue` implements an issue, so a pull
  // request number is refused before any state, writer or runner exists.
  if (isPullRequest(captured))
    throw new Error(
      `#${number} is a pull request, not an issue; run --issue implements an issue (review a pull request with --review-pr)`
    );
  const id = issueTaskId(repo.replaceAll("/", "-"), number, { noWriters });
  return {
    id,
    title: captured.title,
    request: captured.body ?? "",
    input: {
      head: "",
      comments: (captured.comments ?? []).map((comment) =>
        typeof comment === "string" ? comment : (comment.body ?? "")
      ),
    },
  };
}

export function issueTaskId(repo, issue, { noWriters = false } = {}) {
  const number = Number(issue);
  const normalized =
    `github-${repo.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-issue-${number}${noWriters ? "-dry" : ""}`.replace(
      /-+/g,
      "-"
    );
  if (normalized.length <= 64) return normalized;
  const hash = createHash("sha256")
    .update(repo.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const tail = `-issue-${number}${noWriters ? "-dry" : ""}`;
  return `${normalized.slice(0, 64 - hash.length - tail.length - 1)}-${hash}${tail}`;
}

// `gh issue view` also resolves a pull request number; its URL names the kind.
function isPullRequest(captured) {
  return /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/u.test(
    captured?.url ?? ""
  );
}
