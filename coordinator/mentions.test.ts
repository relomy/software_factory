import assert from "node:assert/strict";
import test from "node:test";
import { inertProse, neutralizeMentions } from "./mentions.ts";

const ZW = "\u200b";

test("a scoped package, a CSS at-rule, a user and a team are made inert", () => {
  assert.equal(
    neutralizeMentions("Install @types/node and use @media, ask @alice."),
    `Install @${ZW}types/node and use @${ZW}media, ask @${ZW}alice.`,
  );
  assert.equal(
    neutralizeMentions("cc @octo-org/reviewers"),
    `cc @${ZW}octo-org/reviewers`,
  );
  assert.equal(neutralizeMentions("(@types/node)"), `(@${ZW}types/node)`);
});

test("an email address, a URL and a link destination keep their @", () => {
  for (const text of [
    "mail dev@example.com now",
    "see https://unpkg.com/@types/node today",
    "[the types](https://unpkg.com/@types/node)",
    "[ref]: https://unpkg.com/@types/node",
    "<https://example.com/?u=@bob>",
  ])
    assert.equal(neutralizeMentions(text), text);
});

test("a link's text is prose but its destination is not", () => {
  assert.equal(
    neutralizeMentions("[@bob](https://example.com/@bob)"),
    `[@${ZW}bob](https://example.com/@bob)`,
  );
});

test("a code span and a fence keep their @, a lone backtick does not start a span", () => {
  assert.equal(
    neutralizeMentions("run `npm i @types/node` @bob"),
    `run \`npm i @types/node\` @${ZW}bob`,
  );
  assert.equal(
    neutralizeMentions("run ``a ` @x`` @bob"),
    `run \`\`a \` @x\`\` @${ZW}bob`,
  );
  const fenced = "```sh\nnpm i @types/node\n```";
  assert.equal(neutralizeMentions(fenced), fenced);
  const tilde = "~~~\n@bob\n~~~\n@bob";
  assert.equal(neutralizeMentions(tilde), `~~~\n@bob\n~~~\n@${ZW}bob`);
  assert.equal(neutralizeMentions("it`s @bob here"), `it\`s @${ZW}bob here`);
  assert.equal(neutralizeMentions("```\n@bob"), "```\n@bob");
});

test("applying it twice gives the text of applying it once", () => {
  const text =
    "@a `@b` @org/team x@y.z https://h/@u\n```\n@c\n```\n@@d `lone @e";
  const once = neutralizeMentions(text);
  assert.equal(neutralizeMentions(once), once);
});

test("each place that renders model prose makes a mention inert", async () => {
  const { renderPullRequestText } = await import("./pull-request-text.ts");
  const { updateBranchComment } = await import("./update-branch/comment.ts");
  const { standardsReviewSection } =
    await import("./standards-review-comment.ts");
  const { formatReviewSummary } = await import("./run-report-summary.ts");
  const { buildRunReport } = await import("./report.ts");

  const rendered = renderPullRequestText(
    {
      prTitle: "Bump @types/node",
      prSummary: "Uses @bob.\n\n```text\n@keep\n```",
      prEvidence: "ran @media",
      prMergeDanger: "ping @org/team",
    },
    { title: true },
  );
  assert.equal(rendered.prTitle, "Bump @types/node");
  assert.match(rendered.prBody, new RegExp(`Uses @${ZW}bob`));
  assert.match(rendered.prBody, /\n@keep\n/u);
  assert.match(rendered.prBody, new RegExp(`@${ZW}org/team`));

  const update = updateBranchComment("run", {
    outcome: "needs-human",
    reason: "The model could not resolve `@keep.ts`.",
    question: "Should @alice decide?",
  });
  assert.match(update, new RegExp(`@${ZW}alice`));
  assert.match(update, /`@keep\.ts`/u);

  assert.match(
    standardsReviewSection({ ran: true, verdict: "ok", text: "see @carol" }),
    new RegExp(`@${ZW}carol`),
  );
  assert.match(formatReviewSummary("x @frank"), new RegExp(`@${ZW}frank`));

  const report = buildRunReport({
    taskId: "task",
    status: "human-review",
    implementationReport: {
      summary: "s @gina",
      choices: ["chose @types/node"],
    },
    findings: ["found @media"],
  });
  assert.match(report, new RegExp(`@${ZW}gina`));
  assert.match(report, new RegExp(`chose @${ZW}types/node`));
  assert.match(report, new RegExp(`found @${ZW}media`));
});

test("a mention inside underscore emphasis is made inert", () => {
  assert.equal(neutralizeMentions("_@bob_"), `_@${ZW}bob_`);
  assert.equal(neutralizeMentions("__@bob__"), `__@${ZW}bob__`);
});

test("a lone backtick does not pair with one in the next list item, table row, heading or quote", () => {
  for (const [text, expected] of [
    ["- a ` x @bob\n- b ` y", `- a \` x @${ZW}bob\n- b \` y`],
    ["1. a ` x @bob\n2. b ` y", `1. a \` x @${ZW}bob\n2. b \` y`],
    ["| a ` | @bob |\n| b ` | c |", `| a \` | @${ZW}bob |\n| b \` | c |`],
    ["# h ` @bob\n# i `", `# h \` @${ZW}bob\n# i \``],
    ["> a ` @bob\n> b `", `> a \` @${ZW}bob\n> b \``],
  ] as const)
    assert.equal(neutralizeMentions(text), expected);
  // Within one paragraph a span still runs over a line break.
  assert.equal(
    neutralizeMentions("a `x\n@bob y` @carol"),
    `a \`x\n@bob y\` @${ZW}carol`,
  );
});

test("a link destination with balanced parentheses keeps its @", () => {
  assert.equal(
    neutralizeMentions("[link](http://x/a(b)@c) @d"),
    `[link](http://x/a(b)@c) @${ZW}d`,
  );
  assert.equal(
    neutralizeMentions("[l](https://x.org/wiki/A_(b_(c))@y) @d"),
    `[l](https://x.org/wiki/A_(b_(c))@y) @${ZW}d`,
  );
});

test("the status explanation makes a mention in a recorded reason and in hook evidence inert", async () => {
  const { buildRunReport } = await import("./report.ts");
  const reason =
    'The target\'s commit-msg hook rejected the pull request title "bump @types/node": too long';
  for (const reasonKind of ["invalid-pr-title", "invalid-pr-text"]) {
    const report = buildRunReport({
      taskId: "task",
      status: "needs-human",
      reasonKind,
      reasonPhase: "implementation",
      reason,
    } as never);
    assert.match(report, new RegExp(`Detail: .*@${ZW}types/node`), reasonKind);
  }
  const bypass = buildRunReport({
    taskId: "task",
    status: "needs-human",
    reasonKind: "correction-exhausted",
    hookBypass: {
      detected: true,
      evidence: ["abc1234: commit-msg rejects this commit: no @bob here"],
    },
  } as never);
  assert.match(bypass, new RegExp(`no @${ZW}bob here`));
});

test("inertProse neutralizes a marker and a mention together", () => {
  assert.equal(inertProse("<!-- x --> @bob"), `<\\!-- x --> @${ZW}bob`);
});

test("a bare URL ends where an HTML tag starts, and a tag's attributes keep their @", () => {
  assert.equal(
    neutralizeMentions("https://x.com/a<b>@bob"),
    `https://x.com/a<b>@${ZW}bob`,
  );
  assert.equal(
    neutralizeMentions('<a href="https://x/@y">@z</a>'),
    `<a href="https://x/@y">@${ZW}z</a>`,
  );
  assert.equal(neutralizeMentions("a <b @bob> c"), `a <b @${ZW}bob> c`);
  // GitHub reads a URL up to whitespace or `<`, so punctuation inside it does not end it.
  assert.equal(
    neutralizeMentions("https://github.com/x,@dave"),
    "https://github.com/x,@dave",
  );
});

test("an escaped backtick starts no code span, an escaped backslash does not escape one", () => {
  assert.equal(neutralizeMentions("\\`@bob\\`"), `\\\`@${ZW}bob\\\``);
  assert.equal(neutralizeMentions("\\\\`@bob` @c"), `\\\\\`@bob\` @${ZW}c`);
});

test("a list item of model prose keeps a fence it opens inside the item", async () => {
  const { buildRunReport } = await import("./report.ts");
  const report = buildRunReport({
    taskId: "task",
    status: "human-review",
    implementationReport: {
      summary: "s",
      choices: ["```\n@keep\n```\nthen @bob"],
    },
    findings: ["x\n\n```\n@keep\n```"],
    hookBypass: { detected: true, evidence: ["```\n@keep\n```\nthen @bob"] },
  });
  assert.ok(
    report.includes(`- \`\`\`\n  @keep\n  \`\`\`\n  then @${ZW}bob`),
    report,
  );
  assert.ok(report.includes("- x\n\n  ```\n  @keep\n  ```"), report);
});

test("a question of model prose is one list item", async () => {
  const { buildRunReport } = await import("./report.ts");
  const report = buildRunReport({
    taskId: "task",
    status: "needs-human",
    reasonKind: "question",
    questions: ["```\n@keep\n```\nask @bob"],
  } as never);
  assert.ok(
    report.includes(`- \`\`\`\n  @keep\n  \`\`\`\n  ask @${ZW}bob`),
    report,
  );
});

test("the phase list makes a mention in a recorded phase error inert", async () => {
  const { buildRunReport } = await import("./report.ts");
  const report = buildRunReport({
    taskId: "task",
    status: "failed",
    history: [
      {
        phase: "implementation",
        status: "invalid-result",
        error: "Unsupported implementation result: @bob",
      },
    ],
  });
  assert.match(
    report,
    new RegExp(
      `- implementation: invalid-result \\(Unsupported implementation result: @${ZW}bob\\)`,
    ),
  );
});

test("a fence opened on a list or quote line is closed by its closer, so the prose after it is neutralized", () => {
  for (const block of [
    "1. ```sh\n   x\n   ```",
    "- ```\n  x\n  ```",
    "- a\n  - ```sh\n    x\n    ```",
    "> ```\n> x\n> ```",
    "> - ```\n>   x\n>   ```",
    "  ```\n  x\n```",
    "- ```\n  x\n     ```",
    // The list item or quote ends the fence that has no closer.
    "1. ```sh\n   x",
    "> ```\n> x",
  ])
    assert.equal(
      neutralizeMentions(`${block}\n\n@bob`),
      `${block}\n\n@${ZW}bob`,
      block,
    );
});

test("a fence whose list item ends before its closer leaves the item's prose neutralized", () => {
  assert.equal(
    neutralizeMentions("- ```\n  @a\nb @bob\n```\n@c\n```\n@d"),
    `- \`\`\`\n  @a\nb @${ZW}bob\n\`\`\`\n@c\n\`\`\`\n@${ZW}d`,
  );
});

test("code after a block of raw HTML that runs past a blank line is still code", () => {
  const text = "<!--\nnote\n\n-->\n\n```\n@types/node\n```";
  assert.equal(neutralizeMentions(text), text);
});

test("where the code is in doubt the text is prose", () => {
  for (const text of [
    // Backticks are literal in a block of raw HTML.
    "<div>\n`@bob`\n</div>",
    "<pre>\n\n```\n</pre>\n@bob",
    // A list that starts at 2 does not interrupt a paragraph.
    "a\n2. ```\n@bob",
    // A fence indented four columns is not one.
    "a\n\n    ```\n\n@bob",
    // A table splits a row into cells before it reads code spans.
    "| a | b |\n|---|---|\n| ` | @bob ` |",
    '<a title="`">@bob`',
    // A tag alone on an unindented line ends the item, and the span with it.
    '- ` @bob\n<a title="`">',
    // An indented line ends a table, so the span after it does not start before it.
    "| a\n|-\n    x `\ny @bob `",
    // After a run with no closer, GitHub can leave a later span as text.
    "`` x\n`a`\n`@bob`",
    // An indented blank line keeps an empty list item open.
    "2. \n    \n    <!-- -->\n   ~~~\n@bob",
    // A footnote definition is a block of its own, so no span runs into it.
    "` @bob\n[^a]: x\n@bob `",
    // The delimiter row that makes this a table has a tab, where reading stops.
    "a ` | b\n\t--|--\n@bob `",
  ])
    assert.match(neutralizeMentions(text), new RegExp(`@${ZW}bob`), text);
});
