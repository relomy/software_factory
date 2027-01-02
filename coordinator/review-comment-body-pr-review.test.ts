import assert from "node:assert/strict";
import test from "node:test";
import { buildReviewCommentBody } from "./review-comment-body.ts";
import type { ReviewFinding } from "./review-findings.ts";

const marker = "<!-- software-factory-review:review-7 -->";
const head = "a".repeat(40);
const comparison = { targetBranch: "main", mergeBase: "b".repeat(40), head };
const finding: ReviewFinding = {
  axis: "spec",
  severity: "required",
  confirmed: true,
  disposition: "unresolved",
  path: "src/cache.ts",
  line: 12,
  title: "Retries can create duplicate rows",
  body: "Use the original request key when retrying.",
};

function comment(
  overrides: Partial<Parameters<typeof buildReviewCommentBody>[0]["state"]>,
  request: Partial<Parameters<typeof buildReviewCommentBody>[0]> = {},
) {
  return buildReviewCommentBody({
    marker,
    state: {
      currentHead: head,
      events: [],
      history: [],
      reviewedHeads: [],
      reviewPrReview: true,
      pullRequestReview: comparison,
      reviewDetails: "I traced the retry path after a rejected write.",
      ...overrides,
    },
    published: { commit: head },
    task: { id: "review-7" },
    ...request,
  });
}

test("a held pull request review opens with notices, the verdict, ordered open findings, and fixes before the evidence", () => {
  const state: Parameters<typeof comment>[0] = {
    reviewSummary: "Two follow-up fixes landed.",
    reviewFixChecksNote: "Kept the fixes up to abc123.",
    reviewFindings: [
      {
        ...finding,
        title: "Ruled out race",
        confirmed: false,
        settle: { status: "ruled-out", reason: "A lock guards it." },
      },
      { ...finding, title: "Add a test name", severity: "optional" },
      {
        ...finding,
        title: "Retry may run twice",
        severity: "optional",
        confirmed: false,
      },
      finding,
      {
        ...finding,
        title: "Fixed status mapping",
        disposition: "fixed",
        commit: head,
      },
      {
        ...finding,
        title: "Fixed cache key",
        disposition: "fixed",
        commit: head,
      },
    ],
  };
  const body = comment(state, {
    descriptionNote: "The review corrected the pull request description.",
    screenshotSection: "\n### Browser validation screenshots\n",
    inlineNotice: "\nInline comments not posted: refused\n",
  });
  assert.match(
    body,
    /^<!-- software-factory-review:review-7 -->\n\n\*\*No source issue[^\n]+\*\*\n\n\*\*1 required fix left before merging\. The review fixed 2 problems\.\*\*/u,
  );
  const sections = [
    "**Check before merging:**",
    "The pull request stays a draft",
    "- Unresolved (required, spec): Retries can create duplicate rows",
    "- Suspected, not confirmed (optional, spec): Retry may run twice",
    "- Minor (optional, spec): Add a test name",
    "**Fixed by the review:**",
    "- Fixed status mapping (src/cache.ts:12), commit",
    "- Fixed cache key (src/cache.ts:12), commit",
    "<summary>Ruled out by the settle turn (1)</summary>",
    "- Ruled out race (src/cache.ts:12): A lock guards it.",
    "The review corrected the pull request description.",
    "Kept the fixes up to abc123.",
    "Final review of run `review-7` completed",
    "### Browser validation screenshots",
    "Inline comments not posted: refused",
    "<summary>Review evidence</summary>",
    "Review summary (model-reported, unverified)",
    "Two follow-up fixes landed.",
    "Review details (model-reported, unverified)",
    "I traced the retry path after a rejected write.",
    "</details>",
  ];
  let previous = 0;
  for (const section of sections) {
    const index = body.indexOf(section, previous + 1);
    assert.ok(index > previous, `${section} is out of order or missing`);
    previous = index;
  }
  assert.ok(body.trimEnd().endsWith("</details>"));
});

test("suspicions and minor findings stay open under a no-blockers verdict", () => {
  const body = comment({
    reviewFindings: [
      { ...finding, title: "Minor finding", severity: "optional" },
      { ...finding, title: "Suspected finding", confirmed: false },
    ],
  });
  assert.match(
    body,
    /\*\*No merge blockers found\.\*\*\n\n\*\*Check before merging:\*\*[\s\S]+Suspected finding[\s\S]+Minor finding/u,
  );
  assert.doesNotMatch(body, /required fix left|stays a draft/u);
});

test("an empty saved findings list has a verdict and omits the empty action section", () => {
  const body = comment({ reviewFindings: [] });
  assert.match(body, /\*\*No merge blockers found\.\*\*\n\nFinal review/u);
  assert.doesNotMatch(body, /Check before merging|Nothing left to check/u);
});

test("ordinary review evidence keeps its headings and links as Markdown", () => {
  const body = comment({
    reviewFindings: [],
    reviewDetails:
      "### Retry flow\n\nSee the [notes](docs/retry_notes.md) for `retryWrite`.",
  });
  assert.match(
    body,
    /<summary>Review evidence<\/summary>\n\nReview details \(model-reported, unverified\)\n\n### Retry flow\n\nSee the \[notes\]\(docs\/retry_notes\.md\) for `retryWrite`\.\n\n<\/details>\s*$/u,
  );
});

test("a review without a saved findings list keeps its original open write-up", () => {
  const body = comment({ reviewFindings: null });
  assert.match(
    body,
    /the factory's checks passed on that commit\.\n\nReview details \(model-reported, unverified\)\n\nI traced the retry path/u,
  );
  assert.doesNotMatch(body, /No merge blockers found|Review evidence/u);
});

test("review evidence keeps Markdown around an open fence, wrapper tags, and a factory marker", () => {
  const body = comment({
    reviewFindings: [finding],
    reviewDetails: [
      "### Retry flow",
      "",
      "- Pass a `Result<Row>` to the worker.",
      "  - Reuse the request key.",
      "",
      "```ts",
      "const result: Result<Row> = retry();",
      "```",
      "",
      "</details>",
      "<details open>",
      "<!-- software-factory-review:other -->",
      "",
      "~~~~bash",
      "echo retry",
    ].join("\n"),
  });
  assert.match(
    body,
    /<summary>Review evidence<\/summary>\n\nReview details \(model-reported, unverified\)\n\n### Retry flow/u,
  );
  assert.match(
    body,
    /- Pass a `Result<Row>` to the worker\.\n  - Reuse the request key\./u,
  );
  assert.match(body, /\n```ts\nconst result: Result<Row> = retry\(\);\n```\n/u);
  assert.doesNotMatch(body, /<details open>/u);
  assert.equal(body.match(/<\/details>/gu)?.length, 1);
  assert.doesNotMatch(body, /<!-- software-factory-review:other -->/u);
  assert.match(body, /\n~~~~bash\necho retry\n~~~~\n\n<\/details>\s*$/u);
});

test("review evidence makes footnote definitions inert and leaves references and regexes as written", () => {
  const body = comment({
    reviewFindings: [],
    reviewDetails: [
      "The retry preserves the key.[^retry]",
      "",
      "[^retry]: A note about the retry.",
      "",
      "> [^quoted]: A quoted note.",
      "",
      "- [^listed]: A listed note.",
      "",
      "Match `[^\\s]+` here.",
      "",
      "```js",
      "const re = /[^\\s]+/u;",
      "```",
    ].join("\n"),
  });
  assert.match(body, /preserves the key\.\[\^retry\]\n/u);
  assert.match(body, /\n\\\[\^retry\]: A note/u);
  assert.match(body, /\n> \\\[\^quoted\]: /u);
  assert.match(body, /\n- \\\[\^listed\]: /u);
  assert.match(body, /Match `\[\^\\s\]\+` here\./u);
  assert.match(body, /const re = \/\[\^\\s\]\+\/u;/u);
});

test("a finding keeps its inline code and stays on one line", () => {
  const body = comment({
    reviewFindings: [
      {
        ...finding,
        title: "`loader.ts` drops `Result<Row>`",
        body: "Keep it.\r<details open>\n[^n]: note",
      },
    ],
  });
  assert.match(
    body,
    /\n- Unresolved \(required, spec\): `loader\.ts` drops `Result<Row>` \(src\/cache\.ts:12\): Keep it\. <\\details open> \[\^n\]: note\n/u,
  );
});

test("open and fixed findings occupy two inert lines before checks and evidence", () => {
  const body = comment({
    reviewFindings: [
      { ...finding, body: "Open finding\r```ts\n</details>\nStill open" },
      {
        ...finding,
        disposition: "fixed",
        title: "Fixed finding\n~~~\r<details open>",
      },
    ],
  });
  const open = String(body.split("Final review of run")[0]);
  const lines = open
    .split(/\r\n?|\n/u)
    .filter((line) =>
      /Open finding|Still open|Fixed finding|```|~~~|<\/?details/u.test(line),
    );
  assert.equal(lines.length, 2);
  assert.match(
    String(lines[0]),
    /^- Unresolved[^\n]+Open finding[^\n]+Still open$/u,
  );
  assert.match(String(lines[1]), /^- Fixed finding /u);
  assert.doesNotMatch(open, /<\/?details/u);
  assert.doesNotMatch(open, /^ {0,3}(```|~~~)/mu);
  assert.match(
    body,
    /Final review of run[^\n]+\n\n<details>\n<summary>Review evidence<\/summary>/u,
  );
});

test("an empty diff keeps its own message even after the review saves an empty findings list", () => {
  const body = comment({
    pullRequestReview: { ...comparison, diffEmpty: true },
    reviewFindings: [],
  });
  assert.match(body, /Nothing to review in this PR/u);
  assert.doesNotMatch(body, /No merge blockers found|Review evidence/u);
});

test("a fence one part of the write-up leaves open does not swallow the next part or the closing tag", () => {
  const body = comment({
    reviewFindings: [],
    reviewSummary: "```text\nunfinished",
    reviewDetails: "1. Run it:\n\n   ```sh\n   npm test",
  });
  assert.match(body, /\nunfinished\n```\n\nReview details/u);
  assert.match(body, /\n {3}npm test\n {3}```\n\n<\/details>\s*$/u);
});

test("the write-up and the findings mention no account, also through a broken wrapper tag", () => {
  const body = comment({
    reviewFindings: [{ ...finding, title: "Ping @octocat about retries" }],
    reviewDetails: '<details data-owner="@hubber">\nAsk @monalisa.',
  });
  assert.doesNotMatch(body, /@(?=octocat|hubber|monalisa)/u);
  assert.match(body, /@\u200bhubber[\s\S]+@\u200bmonalisa/u);
});

test("the comment of an Implement run's review, which saves the same findings, keeps its layout", () => {
  const body = comment({ reviewFindings: [], pullRequestReview: null });
  assert.match(
    body,
    /Review details \(model-reported, unverified\)[\s\S]+\*\*Check before merging:\*\*\nNothing left to check/u,
  );
  assert.doesNotMatch(body, /No merge blockers found|Review evidence/u);
});
