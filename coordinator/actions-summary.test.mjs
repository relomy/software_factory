import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { writePublicationSummary } from "./actions-summary.mjs";
import { withCanonical } from "./activity-repair-fixtures.mjs";

test("the Actions summary contains repair instructions even after the writer stops", () =>
  withCanonical(async ({ canonical }) => {
    const path = join(canonical, "summary.md");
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
    });
    const summary = await readFile(path, "utf8");
    assert.ok(summary.length < 1000);
    assert.match(
      summary,
      /Stopped at: branch or draft pull request publication/
    );
    assert.match(summary, /Exact commit recoverability: available/);
    assert.match(
      summary,
      /repair-activity --task-id github-owner-repo-issue-29 --unattended --writer-token-file/
    );
    assert.doesNotMatch(
      summary,
      /sensitive content|secret credential|private\/host/
    );
  }));
