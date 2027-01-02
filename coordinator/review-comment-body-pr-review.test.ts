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
    /<summary>Review evidence<\/summary>\n\n> Review details \(model-reported, unverified\)\n>\n> ### Retry flow\n>\n> See the \[notes\]\(docs\/retry_notes\.md\) for `retryWrite`\.\n\n<\/details>\s*$/u,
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
    ].join("\r\n"),
  });
  assert.match(
    body,
    /<summary>Review evidence<\/summary>\n\n> Review details \(model-reported, unverified\)\n>\n> ### Retry flow/u,
  );
  assert.match(
    body,
    /> - Pass a `Result<Row>` to the worker\.\n> {3}- Reuse the request key\./u,
  );
  assert.match(
    body,
    /\n> ```ts\n> const result: Result<Row> = retry\(\);\n> ```\n/u,
  );
  assert.doesNotMatch(body, /<details open>/u);
  assert.equal(body.match(/<\/details>/gu)?.length, 1);
  assert.doesNotMatch(body, /<!-- software-factory-review:other -->/u);
  assert.match(body, /\n> ~~~~bash\n> echo retry\n\n<\/details>\n$/u);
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
  assert.match(body, /\n> \\\[\^retry\]: A note/u);
  assert.match(body, /\n> > \\\[\^quoted\]: /u);
  assert.match(body, /\n> - \\\[\^listed\]: /u);
  assert.match(body, /Match `\[\^\\s\]\+` here\./u);
  assert.match(body, /const re = \/\[\^\\s\]\+\/u;/u);
});

test("an open or fixed finding keeps its lines under its bullet", () => {
  const body = comment({
    reviewFindings: [
      {
        ...finding,
        title: "`loader.ts` drops `Result<Row>`",
        body: "Keep it:\r\n\r\n```ts\nconst a = 1;\n```\r<details open>\n[^n]: note\n```text\nnever closed",
      },
      { ...finding, disposition: "fixed", title: "Fixed\n</details>\n~~~" },
    ],
  });
  assert.ok(
    body.includes(
      [
        "- Unresolved (required, spec): `loader.ts` drops `Result<Row>` (src/cache.ts:12): Keep it:",
        "",
        "  ```ts",
        "  const a = 1;",
        "  ```",
        "  <\\details open>",
        "  \\[^n]: note",
        "  ```text",
        "  never closed",
        "",
        "**Fixed by the review:**",
        "- Fixed",
        "  <\\/details>",
        "  ~~~ (src/cache.ts:12)",
        "",
        "Final review of run",
      ].join("\n"),
    ),
    body,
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

test("a fence on a list-marker line gets no stray fence, and an open one ends with its part", () => {
  const balanced = "1. ```sh\n   npm test\n   ```\n\nDone.";
  const body = comment({
    reviewFindings: [],
    reviewSummary: balanced,
    reviewDetails: "- ```sh\n  npm test\n\n<pre>\nleft open",
  });
  assert.ok(
    body.endsWith(
      [
        "> Review summary (model-reported, unverified)",
        ">",
        "> 1. ```sh",
        ">    npm test",
        ">    ```",
        ">",
        "> Done.",
        "",
        "> Review details (model-reported, unverified)",
        ">",
        "> - ```sh",
        ">   npm test",
        ">",
        "> <pre>",
        "> left open",
        "",
        "</details>",
        "",
      ].join("\n"),
    ),
    body,
  );
});

test("an opener that would hide the text after it is escaped once, in the write-up and in a finding", () => {
  const hostile = "<?php\n<!DOCTYPE x\n<![CDATA[ y\n<!-- z";
  const shown = ["<\\?php", "<\\!DOCTYPE x", "<\\![CDATA[ y", "<\\!-- z"];
  const body = comment({
    reviewSummary: hostile,
    reviewDetails: hostile,
    reviewFindings: [
      { ...finding, body: hostile },
      {
        ...finding,
        confirmed: false,
        settle: { status: "ruled-out", reason: hostile },
      },
    ],
  });
  assert.doesNotMatch(body.slice(marker.length), /<[?!]|<\\\\/u);
  for (const text of shown)
    assert.equal(body.split(text).length - 1, 4, `${text}\n${body}`);
});

test("a details or summary tag is escaped in prose, a glued one too, and a type in code is not", () => {
  const code = "`Promise<Summary>` `Array<DetailsRow>` `</details>`";
  const types = "<SummaryCard /> Result<Row>";
  const tags =
    "<summary>x</summary> a<details open> b</DETAILS > <details/> Box<Details>";
  const body = comment({
    reviewDetails: `${code} ${types}\n${tags}`,
    reviewFindings: [{ ...finding, body: `${code} ${types}\n${tags}` }],
  });
  assert.equal(body.split(`${code} ${types}`).length - 1, 2, body);
  assert.equal(
    body.split(
      "<\\summary>x<\\/summary> a<\\details open> b<\\/DETAILS > <\\details/> Box<\\Details>",
    ).length - 1,
    2,
    body,
  );
});

test("code keeps its text in the write-up, a finding and a ruled-out finding", () => {
  const span =
    "Use `List<object>`, `<\\d+>`, `<?php` and `Map<string | null, <table>>`.";
  const fenced = [
    "```html",
    "<!DOCTYPE html>",
    "<?php",
    "<table><details>",
    "[key: string]: number",
    "```",
  ];
  const text = [span, "", ...fenced].join("\n");
  const body = comment({
    reviewDetails: text,
    reviewFindings: [
      { ...finding, body: text },
      {
        ...finding,
        confirmed: false,
        settle: { status: "ruled-out", reason: text },
      },
    ],
  });
  const quoted = [`> ${span}`, ">", ...fenced.map((line) => `> ${line}`)];
  assert.ok(body.includes(quoted.join("\n")), body);
  assert.ok(body.includes(fenced.map((line) => `  ${line}`).join("\n")), body);
  // Flattened to one line, the fence is a code span.
  assert.ok(body.includes(`${span} ${fenced.join(" ")}`), body);
});

test("text that only looks like code is still made inert", () => {
  const hostile = [
    // A list item ends the fence, and a lone backtick in one paragraph does not open a span in the next.
    "- ```\n  x\n<details>\n```",
    "a `\n\n<details> `",
    // A backtick in a tag's attribute opens no code span.
    '<a title="`"> <details> `',
    // The tab closes the fence only once the text is quoted or indented.
    "```\na\n\t```\n<details>",
    // A list that cannot interrupt a paragraph opens no fence.
    "a\n2. ```\n<details>",
    "| ` | <details> ` |\n|---|---|",
    // A tag alone on its line ends a table, which it would not a paragraph.
    '| a |\n|---|\n<a t="`">\n`<details>`',
  ];
  for (const text of hostile) {
    const body = comment({
      reviewDetails: text,
      reviewFindings: [{ ...finding, body: text }],
    });
    assert.equal(body.match(/<details>/gu)?.length, 1, `${text}\n${body}`);
  }
});

test("a link reference definition is shown as text and cannot link other parts of the comment", () => {
  const definitions =
    "[P1]: text\n> [spec]: https://example.com/a\n- [two\nlines]: /b\n\nSee [spec] and [notes](a.md).";
  const body = comment({
    reviewDetails: definitions,
    reviewFindings: [
      { ...finding, body: definitions },
      { ...finding, disposition: "fixed", title: "[spec]: /c" },
    ],
  });
  for (const line of [
    "> \\[P1]: text",
    "> > \\[spec]: https://example.com/a",
    "> - \\[two",
    "> See [spec] and [notes](a.md).",
    "\n  > \\[spec]: https://example.com/a",
    "\n  - \\[two",
    "\n- \\[spec]: /c",
  ])
    assert.ok(body.includes(line), `${line}\n${body}`);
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

test("a comment without a verdict escapes nothing more than before in its folded sections", () => {
  const ruledOut = {
    ...finding,
    title: "[^a]: <SummaryCard> <?x",
    confirmed: false,
    settle: { status: "ruled-out" as const, reason: "[b]: c" },
  };
  const body = comment({
    reviewFindings: [ruledOut],
    pullRequestReview: null,
  });
  assert.ok(
    body.includes("\n- [^a]: <\\SummaryCard> <?x (src/cache.ts:12): [b]: c\n"),
    body,
  );
});

test("a finding's text cannot open an element that keeps the sections after it inside", () => {
  const tags = [
    "applet",
    "caption",
    "marquee",
    "object",
    "select",
    "table",
    "template",
  ];
  const hostile = tags.map((tag) => `<${tag}> </${tag}>`).join(" ");
  const body = comment({
    reviewFindings: [
      { ...finding, body: hostile },
      {
        ...finding,
        confirmed: false,
        settle: { status: "ruled-out", reason: hostile },
      },
    ],
  });
  for (const tag of tags)
    assert.equal(
      body.split(`<\\${tag}> <\\/${tag}>`).length - 1,
      2,
      `${tag}\n${body}`,
    );
});

test("a finding body that opens with a code fence starts on its own line", () => {
  const body = comment({
    reviewFindings: [
      { ...finding, body: "```ts\nretry();\n```" },
      { ...finding, confirmed: false, body: "~~~\nretry();\n~~~" },
    ],
  });
  for (const lines of [
    ["(src/cache.ts:12):", "  ```ts", "  retry();", "  ```"],
    ["(src/cache.ts:12):", "  ~~~", "  retry();", "  ~~~"],
  ])
    assert.ok(body.includes(lines.join("\n")), body);
});

test("a note after a body that ends with a fence starts on its own line, and an opener keeps its info string", () => {
  const minor = { ...finding, severity: "optional" as const };
  const body = comment({
    reviewFindings: [
      { ...minor, body: "```ts\nretry();\n```", reason: "Out of scope." },
      {
        ...minor,
        confirmed: false,
        body: "~~~\nwait();\n~~~",
        settle: { status: "unanswered" },
      },
      {
        ...minor,
        confirmed: false,
        body: "````\nstop();\n````",
        settle: { status: "blocked", reason: "No sandbox." },
      },
      { ...minor, body: "See:\n```ts title\nopen();\n```" },
    ],
  });
  for (const lines of [
    ["  ```", "  Not fixed: Out of scope."],
    ["  ~~~", "  The settle turn gave no answer."],
    ["  ````", "  Could not settle: No sandbox."],
    ["  ```ts title", "  open();"],
  ])
    assert.ok(body.includes(lines.join("\n")), `${lines[1]}\n${body}`);
});
