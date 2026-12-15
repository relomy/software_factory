// How the report words a review whose result block stayed unreadable: the pull request's state, the raw review and
// where it was posted, and a reviewer commit's preserve commands; and that no factory marker in a raw block or an error
// reaches the report intact. Pure `buildRunReport` calls on recorded states.
import assert from "node:assert/strict";
import test from "node:test";
import { findByMarker } from "./markers.ts";
import {
  checksFailedMarker,
  reviewMarker,
  runMarker,
  unparsedReviewMarker,
} from "./publication.ts";
import { buildRunReport, reportMarker } from "./report.ts";
import { invalidResultState } from "./report-fixtures.ts";

// A review whose result block was still invalid after the resume, as the engine records it. `head` is a reviewer
// commit (it moved off the reviewed head); `pullRequest` is whether the run has one; `comment` is what posting the
// raw block on it came to.
function unreadableReviewState({
  head,
  pullRequest = true,
  comment = { status: "posted", commentId: 9 },
  blocks,
}: {
  head?: string;
  pullRequest?: boolean;
  comment?: { status: string; commentId?: number; error?: string };
  blocks?: string[];
} = {}) {
  const raw = '{"result":"approved","summary":"Trusted?"}```</summary>';
  const error =
    "Unexpected non-whitespace character after JSON at position 3015";
  const reviewed = "3".repeat(40);
  return {
    taskId: "review-task",
    status: head ? "failed" : "human-review",
    ...(head
      ? {
          reasonKind: "invalid-result" as const,
          reason: `The review phase's <factory-result> block was still invalid after the resume: ${error}`,
        }
      : {}),
    startingCommit: "1".repeat(40),
    currentHead: head ?? reviewed,
    executionConfig: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
    runRepository: { repositoryPath: "/run/repository" },
    ...(pullRequest
      ? {
          publication: {
            branch: "factory/review-task",
            commit: reviewed,
            pullRequest: { number: 7, draft: true },
          },
        }
      : {}),
    unreadableReview: { error, comment },
    checkAttempts: [{ attempt: 1, head: reviewed, result: "passed" }],
    history: [
      {
        phase: "review",
        status: "invalid-result",
        error: `agent result did not contain valid JSON: ${error}`,
        ...(head ? { modelWork: { head } } : {}),
        invalidResult: {
          kind: "invalid",
          error,
          blocks: blocks ?? [raw],
          turns: [1, 2].map((turn) => ({
            kind: "invalid",
            error,
            blocks: blocks ?? [raw],
            evidence: `evidence/review-task/review-attempt-001-${turn}.json`,
          })),
        },
      },
    ],
    raw,
    error,
  };
}

test("a human-review end with an unreadable review says so, that the PR was left draft and that exit 0 is not readiness", () => {
  const { raw, error, ...state } = unreadableReviewState();
  const body = buildRunReport(state);
  assert.match(
    body,
    /review result unreadable; raw review posted on the PR; PR left draft/,
  );
  assert.match(body, /Exit 0 here does not mean the PR is ready\./);
  assert.doesNotMatch(body, /ready for human review/i);
  assert.doesNotMatch(body, /product question/i);
  // The raw review and the error are in the report; the raw text is never the summary.
  assert.ok(body.includes(`Error: ${error}`));
  assert.ok(body.includes(`\n\`\`\`\`\n${raw}\n\`\`\`\`\n`));
  assert.equal(body.split("Trusted?").length, 2);
  assert.match(body, /### Summary\n\nNo summary was provided by the run\./);
  assert.match(body, /evidence\/review-task\/review-attempt-001-2\.json/);
  assert.doesNotMatch(body, /saved-|push origin/);
});

test("an unreadable review with no PR says there is none and keeps the raw review in the report", () => {
  const {
    raw,
    error: _error,
    ...state
  } = unreadableReviewState({
    pullRequest: false,
    comment: { status: "skipped" },
  });
  const body = buildRunReport(state);
  assert.match(body, /review result unreadable; there is no PR/);
  assert.match(body, /raw review is in this report and the run state/);
  assert.doesNotMatch(body, /posted on the PR|PR left draft/);
  assert.match(body, /Exit 0 here does not mean the PR is ready\./);
  assert.ok(body.includes(raw));
});

test("an unreadable review whose comment could not be written says so and does not claim it was posted", () => {
  const {
    raw: _raw,
    error: _error,
    ...state
  } = unreadableReviewState({
    comment: { status: "failed", error: "comment write refused" },
  });
  const body = buildRunReport(state);
  assert.match(body, /review result unreadable; /);
  assert.match(body, /could not be posted on the PR \(comment write refused\)/);
  assert.match(body, /PR left draft/);
  assert.doesNotMatch(body, /raw review posted on the PR/);
});

test("an unreadable review on a PR that is not draft says it was left as it was", () => {
  const { raw: _raw, error: _error, ...state } = unreadableReviewState();
  state.publication!.pullRequest.draft = false;
  const body = buildRunReport(state);
  assert.match(
    body,
    /review result unreadable; raw review posted on the PR; PR left as it was/,
  );
  assert.doesNotMatch(body, /PR left draft/);
});

test("a failed unreadable review with a reviewer commit reports the commit, the PR left as it was, the comment and the commands", () => {
  const head = "5".repeat(40);
  const { raw, error, ...state } = unreadableReviewState({ head });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /product question/i);
  assert.match(
    body,
    /the model's result report was unusable and nothing from it was used/i,
  );
  assert.match(body, /The review phase's <factory-result> block/);
  assert.ok(body.includes(`Error: ${error}`));
  assert.ok(body.includes(`\n\`\`\`\`\n${raw}\n\`\`\`\`\n`));
  assert.equal(body.split("Trusted?").length, 2);
  assert.match(body, /### Summary\n\nNo summary is available/);
  assert.match(
    body,
    new RegExp(
      `- Reviewer commit: ${head} \\(its result report was then unusable\\)`,
    ),
  );
  // The review ran no checks; the PR stayed as it was; the raw block went to the PR as a comment.
  assert.doesNotMatch(body, /configured checks ran on it/);
  assert.match(body, /No final checks ran/);
  assert.match(body, /pull request was left as it was/i);
  assert.match(body, /raw block was posted on the pull request as a comment/i);
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' fetch '/run/repository' '${head}' && git -C '/work/repo' branch 'factory/issue-37-saved-5555555' '${head}'`,
    ),
  );
  // The push goes to the pull request's own branch, not the task branch's name.
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' push origin '${head}:refs/heads/factory/review-task'`,
    ),
  );
});

test("a failed unreadable review with no PR says no comment was posted", () => {
  const head = "5".repeat(40);
  const {
    raw,
    error: _error,
    ...state
  } = unreadableReviewState({
    head,
    pullRequest: false,
    comment: { status: "skipped" },
  });
  const body = buildRunReport(state);
  assert.match(body, /no pull request exists, so no comment was posted/i);
  assert.ok(body.includes(raw));
  assert.match(body, /push origin '5{40}:refs\/heads\/factory\/issue-37'/);
});

// The report is a comment body, and `findByMarker` matches markers by substring: a raw block or an error
// that holds a factory marker must not make the report comment look like another marker's comment.
test("a raw block or error holding any factory marker reaches the report with no marker intact", () => {
  const markers = [
    runMarker("t"),
    reviewMarker("t"),
    checksFailedMarker("t"),
    reportMarker("t"),
    "<!-- software-factory-readiness:t -->",
    unparsedReviewMarker("t"),
  ];
  const planted = `${markers.join("\n")}\n<!<!----`;
  for (const [name, build] of [
    ["an implementation", invalidResultState],
    ["a review", unreadableReviewState],
  ] as const) {
    const { raw: _raw, error: _error, ...state } = build();
    const entry = state.history[0]!;
    entry.invalidResult.blocks = [planted];
    entry.invalidResult.error = planted;
    const body = buildRunReport(state);
    // The report's own marker leads its body; only the text after it is the model's.
    const [ownMarker, ...rest] = body.split("\n");
    assert.equal(ownMarker, reportMarker(state.taskId));
    // The run record's own marker closes the body; it holds no model text.
    const text = rest
      .join("\n")
      .split("\n<!-- software-factory-run-record:")[0]!;
    for (const marker of markers)
      assert.equal(
        findByMarker([{ body: text }], marker),
        undefined,
        `${name} report: ${marker}`,
      );
    assert.doesNotMatch(text, /<!--/);
  }
});
