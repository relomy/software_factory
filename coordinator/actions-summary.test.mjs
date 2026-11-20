import assert from "node:assert/strict";
import test from "node:test";
import {
  writePublicationSummary,
  writeRequestSummary,
} from "./actions-summary.mjs";

test("the Actions summary contains repair instructions even after the writer stops", async () => {
  const path = "summary.md";
  let summary;
  await writePublicationSummary({
    taskId: "github-owner-repo-issue-29",
    state: {
      publicationNeedsAttention: true,
      error: "long raw log " + "sensitive content ".repeat(1000),
      runRepository: { repositoryPath: "/private/host/location" },
      activity: {
        policy: "enabled",
        sync: {
          operation: "remove",
          status: "failed",
          detail: "secret credential",
        },
      },
    },
    stoppedAt: "branch or draft pull request publication",
    recoverability: "available",
    next: "Resolve the blocker, then reapply agent:implement.",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: path },
    unattended: true,
    append: async (destination, content) => {
      assert.equal(destination, path);
      summary = content;
    },
  });
  assert.ok(summary.length < 1000);
  assert.match(summary, /Stopped at: branch or draft pull request publication/);
  assert.match(summary, /Exact commit recoverability: available/);
  assert.match(
    summary,
    /repair-activity --task-id github-owner-repo-issue-29 --unattended --writer-token-file/
  );
  assert.doesNotMatch(
    summary,
    /sensitive content|secret credential|private\/host/
  );
});

test("route refusal summary contains only the closed code and next action", async () => {
  let summary;
  await writeRequestSummary({
    code: "no-new-input",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
    append: async (_path, content) => {
      summary = content;
    },
  });
  assert.match(summary, /Refusal: no-new-input/);
  assert.match(summary, /Next action: Post a comment on the issue/);
  assert.doesNotMatch(summary, /\/Users\/|error|npm ci/);
});
