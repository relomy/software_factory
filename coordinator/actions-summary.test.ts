import assert from "node:assert/strict";
import test from "node:test";
import {
  writePublicationSummary,
  writeRequestSummary,
} from "./actions-summary.ts";

test("the Actions summary tells the operator to remove stale labels in GitHub even after the writer stops", async () => {
  const path = "summary.md";
  let summary!: string;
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
    } as Parameters<typeof writePublicationSummary>[0]["state"],
    stoppedAt: "branch or draft pull request publication",
    recoverability: "available",
    next: "Resolve the blocker, then reapply agent:implement.",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: path },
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
    /After `status` shows execution `github-owner-repo-issue-29` ended \(or after `abandon`\), remove its stale `agent:in-progress` label in GitHub/,
  );
  assert.doesNotMatch(
    summary,
    /coordinator\/cli\.ts|--unattended|--writer|```/,
  );
  assert.doesNotMatch(
    summary,
    /sensitive content|secret credential|private\/host/,
  );
});

test("the Actions summary names a GitHub 403 refusal as a code span, and omits the line without one", async () => {
  const summaryFor = async (stopReason?: unknown) => {
    let summary!: string;
    await writePublicationSummary({
      taskId: "github-owner-repo-issue-29",
      state: undefined,
      stopReason,
      stoppedAt: "draft pull request publication",
      recoverability: "available",
      next: "Reapply agent:implement.",
      env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
      append: async (_destination, content) => {
        summary = content;
      },
    });
    return summary;
  };
  const refused = await summaryFor({
    githubRefusal: "Resource not accessible by `integration`",
  });
  // The text is a code span with its own backticks neutralised, so it cannot render a link or a mention.
  assert.match(
    refused,
    /\nGitHub refused \(HTTP 403\): `Resource not accessible by 'integration'`\n/,
  );
  assert.doesNotMatch(await summaryFor({}), /GitHub refused/);
  assert.doesNotMatch(await summaryFor({ githubRefusal: 403 }), /refused/);
});

test("route refusal summary contains only the closed code and next action", async () => {
  let summary!: string;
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

test("route refusal summary names a code outside the closed set as not-retryable", async () => {
  let summary!: string;
  await writeRequestSummary({
    code: "made-up-code",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
    append: async (_path, content) => {
      summary = content;
    },
  });
  assert.match(summary, /Refusal: not-retryable/);
  assert.doesNotMatch(summary, /made-up-code/);
});

test("request summary names each routed path with closed facts only", async () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ route: "first" }, /Route: first implementation/],
    [{ route: "recover-publication" }, /Route: publication recovery/],
    [
      {
        route: "retry",
        runId: "11111111-1111-4111-8111-111111111111",
        status: "needs-human",
        reason: "question",
        runNumber: 2,
        error: "/private/error",
      },
      /Route: retry of run `11111111-1111-4111-8111-111111111111` \(ended `needs-human`, `question`\), run 2 of 3/,
    ],
    [
      {
        route: "retry",
        runId: "11111111-1111-4111-8111-111111111111",
        status: "failed",
        reason: "failed",
        runNumber: 3,
      },
      /Route: retry of run `11111111-1111-4111-8111-111111111111` \(ended `failed`, `failed`\), run 3 of 3/,
    ],
    [{ route: "refuse", code: "cap-reached" }, /Route: refused: `cap-reached`/],
    [{ route: "unrecognized" }, /Route: unknown route/],
  ];
  await Promise.all(
    cases.map(async ([args, expected]) => {
      let summary!: string;
      await writeRequestSummary({
        ...args,
        env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
        append: async (_path, content) => {
          summary = content;
        },
      });
      assert.match(summary, expected);
      assert.doesNotMatch(summary, /\/private|error/);
    }),
  );
});

test("the Actions summary repair text names the pull request a review labelled", async () => {
  let summary!: string;
  await writePublicationSummary({
    taskId: "review-7-abcdef12",
    state: {
      activityTarget: { repo: "o/r", number: 7, kind: "pull-request" },
      activity: {
        policy: "enabled",
        sync: { operation: "remove", status: "failed" },
      },
    },
    stoppedAt: "review",
    next: "Inspect the saved run.",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
    append: async (_path, content) => {
      summary = content;
    },
  });
  assert.match(
    summary,
    /remove its stale `agent:in-progress` label on pull request o\/r#7 in GitHub/,
  );
});

test("route refusal summary names a model refusal plainly, with no raw value", async () => {
  let summary!: string;
  await writeRequestSummary({
    code: "model-not-allowed",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
    append: async (_path, content) => {
      summary = content;
    },
  });
  assert.match(
    summary,
    /\nRefused: the request's `Model:` entry is not on the allowlist\.\n/,
  );
  assert.match(summary, /Refusal: model-not-allowed/);
  assert.doesNotMatch(summary, /Refused: .*not-retryable/);
});

// An Implement run labels the pull request it published as well as its issue; a failed write there is a stale label
// the operator must fix by hand, on the pull request.
async function summaryOfPullRequestLabels(
  activity: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  let summary!: string;
  await writePublicationSummary({
    taskId: "github-o-r-issue-7",
    state: {
      activityTarget: { repo: "o/r", number: 7, kind: "issue" },
      publication: { pullRequest: { number: 12 } },
      activity: { policy: "enabled", ...activity },
      ...extra,
    },
    stoppedAt: "review",
    next: "Inspect the saved run.",
    env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "summary.md" },
    append: async (_path, content) => {
      summary = content;
    },
  });
  return summary;
}

test("the Actions summary repair text names the pull request whose in-progress removal failed", async () => {
  const summary = await summaryOfPullRequestLabels({
    sync: { operation: "remove", status: "confirmed" },
    pullRequestSync: { operation: "remove", status: "failed" },
  });
  assert.match(
    summary,
    /remove its stale `agent:in-progress` label on pull request o\/r#12 in GitHub/,
  );
});

test("the Actions summary repair text names the pull request in the repository its URL names, not the issue's", async () => {
  const summary = await summaryOfPullRequestLabels(
    { pullRequestSync: { operation: "remove", status: "failed" } },
    {
      activityTarget: { repo: "other/repo", number: 7, kind: "issue" },
      publication: {
        pullRequest: { number: 12, url: "https://github.com/o/r/pull/12" },
      },
    },
  );
  assert.match(summary, /label on pull request o\/r#12 in GitHub/);
});

test("the Actions summary repair text names the pull request whose attention label was not set", async () => {
  const summary = await summaryOfPullRequestLabels(
    {
      sync: { operation: "remove", status: "confirmed" },
      attentionSync: { operation: "add", status: "confirmed" },
      pullRequestAttentionSync: { operation: "add", status: "failed" },
    },
    { publicationNeedsAttention: true },
  );
  assert.match(
    summary,
    /add `agent:needs-attention` on pull request o\/r#12 in GitHub/,
  );
});

test("the Actions summary asks for no pull request repair when its labels settled", async () => {
  const settled = await summaryOfPullRequestLabels({
    sync: { operation: "remove", status: "confirmed" },
    pullRequestSync: { operation: "remove", status: "confirmed" },
  });
  assert.doesNotMatch(settled, /o\/r#12/);
  // The label an automatic review is to remove is on the pull request on purpose.
  const followed = await summaryOfPullRequestLabels(
    {
      sync: { operation: "remove", status: "confirmed" },
      pullRequestSync: { operation: "add", status: "confirmed" },
    },
    { automaticReviewFollows: true },
  );
  assert.doesNotMatch(followed, /o\/r#12/);
});
