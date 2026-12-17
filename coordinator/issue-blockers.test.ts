import assert from "node:assert/strict";
import test from "node:test";
import { openBlockersReader } from "./issue-blockers.ts";

const read = (pages: unknown) =>
  openBlockersReader(async () => JSON.stringify(pages))("example/fixture", 893);

// A trimmed issue object as `GET /repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by` returns it.
const issueObject = (
  repo: string,
  number: number,
  state: "open" | "closed",
) => ({
  id: 4000000000 + number,
  node_id: `I_kwDOexample${number}`,
  url: `https://api.github.com/repos/${repo}/issues/${number}`,
  repository_url: `https://api.github.com/repos/${repo}`,
  html_url: `https://github.com/${repo}/issues/${number}`,
  number,
  title: `Blocker ${number}`,
  state,
  state_reason: state === "closed" ? "completed" : null,
  user: { login: "operator", type: "User" },
  labels: [],
  assignees: [],
  comments: 0,
  author_association: "OWNER",
  issue_dependencies_summary: {
    blocked_by: 0,
    total_blocked_by: 0,
    blocking: 1,
    total_blocking: 1,
  },
});

test("only open blockers are returned, named across repositories", async () => {
  // `gh api --paginate --slurp` wraps each page's array of issue objects in one outer array.
  assert.deepEqual(
    await read([
      [
        issueObject("example/fixture", 910, "closed"),
        issueObject("Example/Fixture", 911, "open"),
      ],
      [issueObject("other/repo", 5, "open")],
    ]),
    ["#911", "other/repo#5"],
  );
});

test("a response of the wrong shape is a failed read", async () => {
  await assert.rejects(read({ message: "Not Found" }), /Unreadable/u);
  await assert.rejects(read([[{ state: "open" }]]), /Unreadable/u);
});
