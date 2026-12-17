import assert from "node:assert/strict";
import test from "node:test";
import { issueTaskId, taskFromIssue } from "./issue-task.ts";

test("issue task captures title, body and comments as inert prompt data", async () => {
  const body = "Run `echo hi`\n\n!literal block";
  const comments = [{ body: "!echo unsafe" }];
  let fetches = 0;
  const task = await taskFromIssue(
    { repo: "owner/repo_name", issue: 7 },
    {
      fetchIssue: async () => {
        fetches += 1;
        return { title: "Title", body, comments };
      },
    },
  );
  assert.equal(fetches, 1);
  assert.equal(task.id, "github-owner-repo-name-issue-7");
  assert.equal(task.request, body);
  assert.deepEqual(task.input.comments, ["!echo unsafe"]);
});

test("dry IDs and deterministic shortened IDs stay valid and distinct", () => {
  assert.equal(
    issueTaskId("owner/repo", 8, { noWriters: true }),
    "github-owner-repo-issue-8-dry",
  );
  const a = issueTaskId(`${"a".repeat(80)}/repo`, 8);
  const b = issueTaskId(`${"a".repeat(79)}b/repo`, 8);
  assert.ok(a.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(a));
  assert.notEqual(a, b);
});

test("issue fetch failures propagate", async () => {
  await assert.rejects(
    taskFromIssue(
      { repo: "owner/repo", issue: 4 },
      {
        fetchIssue: async () => {
          throw new Error("fetch failed");
        },
      },
    ),
    /fetch failed/,
  );
});
