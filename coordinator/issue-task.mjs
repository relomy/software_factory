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

export function issueTaskId(
  repo,
  issue,
  { noWriters = false, suffix = "" } = {}
) {
  const number = Number(issue);
  const normalized =
    `github-${repo.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-issue-${number}${noWriters ? "-dry" : ""}${suffix}`.replace(
      /-+/g,
      "-"
    );
  if (normalized.length <= 64) return normalized;
  const hash = createHash("sha256")
    .update(repo.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const tail = `-issue-${number}${noWriters ? "-dry" : ""}${suffix}`;
  return `${normalized.slice(0, 64 - hash.length - tail.length - 1)}-${hash}${tail}`;
}
