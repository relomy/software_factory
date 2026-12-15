// The coordinator renders the pull request body from three model-written fields and normalizes what it safely can, so
// the rules of a valid title and body are enforced by construction. The seam is `renderPullRequestText` (and
// `pullRequestTextProblem`, which the runner asks whether a correction turn is needed).
import assert from "node:assert/strict";
import test from "node:test";
import {
  pullRequestTextProblem,
  renderPullRequestText,
} from "./pull-request-text.ts";

const fields = {
  prTitle: "feat(scope): do a thing",
  prSummary: "Does a thing.\n\n```text\nsubmit\n  save\n```",
  prEvidence: "Tests pass.",
  prMergeDanger: "**Door:** two-way",
};

test("the coordinator writes the three template headings, in order, around the model's fields", () => {
  const rendered = renderPullRequestText(fields, { title: true });
  assert.equal(rendered.prTitle, "feat(scope): do a thing");
  assert.equal(
    rendered.prBody,
    "## Summary\n\nDoes a thing.\n\n```text\nsubmit\n  save\n```\n\n## Evidence\n\nTests pass.\n\n## Merge Danger\n\n**Door:** two-way\n",
  );
  assert.deepEqual(rendered.normalizations, []);
});

test("a title with several lines keeps its first line and records it", () => {
  const rendered = renderPullRequestText(
    { ...fields, prTitle: "feat: first line\n\nBody-like text\nmore" },
    { title: true },
  );
  assert.equal(rendered.prTitle, "feat: first line");
  assert.deepEqual(rendered.normalizations, [
    "prTitle: kept its first line only",
  ]);
});

test("a review's text has no title: a stray prTitle is ignored", () => {
  const rendered = renderPullRequestText(fields, { title: false });
  assert.equal(rendered.prTitle, undefined);
  assert.match(rendered.prBody, /^## Summary\n\nDoes a thing\./u);
});

for (const [name, change, message] of [
  [
    "a missing prTitle",
    { prTitle: undefined },
    "Result requires a non-empty prTitle",
  ],
  [
    "an empty prTitle",
    { prTitle: "  \n " },
    "Result requires a non-empty prTitle",
  ],
  [
    "a missing prSummary",
    { prSummary: undefined },
    "Result requires a non-empty prSummary",
  ],
  [
    "an empty prEvidence",
    { prEvidence: "   " },
    "Result requires a non-empty prEvidence",
  ],
  [
    "a non-string prMergeDanger",
    { prMergeDanger: ["x"] },
    "Result requires a non-empty prMergeDanger",
  ],
  [
    "a factory marker in prSummary",
    {
      prSummary: "text <!-- software-factory-run: x -->\n\n```text\nsave\n```",
    },
    "prSummary cannot contain coordinator-owned factory markers",
  ],
  [
    "a factory marker in prMergeDanger, in any case",
    { prMergeDanger: "<!--  SOFTWARE-FACTORY-marker -->" },
    "prMergeDanger cannot contain coordinator-owned factory markers",
  ],
  [
    "a foreign template heading in a field",
    {
      prSummary: "Does a thing.\n\n## Evidence\n\nsneaky\n\n```text\nsave\n```",
    },
    'prSummary cannot contain a "## Summary", "## Evidence" or "## Merge Danger" heading; the coordinator writes them',
  ],
  [
    "a field that is only a closing directive",
    { prEvidence: "Closes #5" },
    "Result requires a non-empty prEvidence after its issue-closing directives were removed",
  ],
] as const)
  test(`rendering rejects ${name}`, () => {
    assert.throws(
      () => renderPullRequestText({ ...fields, ...change }, { title: true }),
      { message },
    );
  });

test("a field's own leading template heading is dropped, not rejected", () => {
  const rendered = renderPullRequestText(
    {
      ...fields,
      prSummary: "## Summary\n\nDoes a thing.\n\n```text\nsave\n```",
    },
    { title: true },
  );
  assert.equal(
    rendered.prBody.match(/^## Summary$/gmu)?.length,
    1,
    rendered.prBody,
  );
  assert.match(rendered.prBody, /^## Summary\n\nDoes a thing\.\n\n```text/u);
  assert.deepEqual(rendered.normalizations, [
    "prSummary: dropped its own leading heading",
  ]);
});

for (const verb of [
  "close",
  "closes",
  "closed",
  "fix",
  "fixes",
  "fixed",
  "resolve",
  "resolves",
  "resolved",
])
  for (const reference of ["#42", "relomy/software_factory#42"])
    test(`an issue-closing directive "${verb} ${reference}" is stripped from a field and recorded`, () => {
      const directive = `  ${verb[0]!.toUpperCase()}${verb.slice(1)} ${reference}`;
      const rendered = renderPullRequestText(
        {
          ...fields,
          prSummary: `Does a thing.\n${directive}\nMore prose.${"\n\n```text\nx\n```"}`,
        },
        { title: true },
      );
      assert.equal(rendered.prBody.includes(reference), false);
      assert.match(
        rendered.prBody,
        /^## Summary\n\nDoes a thing\.\nMore prose\.\n\n```text/u,
      );
      assert.deepEqual(rendered.normalizations, [
        `prSummary: stripped the issue-closing directive "${directive.trim()}"`,
      ]);
    });

test("a non-closing issue reference stays", () => {
  const rendered = renderPullRequestText(
    {
      ...fields,
      prSummary:
        "Refs #42 and Part of #7. Closes nothing here.\n\n```text\nsave\n```",
    },
    { title: true },
  );
  assert.match(rendered.prBody, /Refs #42 and Part of #7/u);
  assert.deepEqual(rendered.normalizations, []);
});

test("an implementation needs every field; the problem names the first rule broken", () => {
  assert.equal(
    pullRequestTextProblem(
      "implementation",
      { result: "implemented", ...fields },
      { required: true, committed: true },
    ),
    undefined,
  );
  assert.equal(
    pullRequestTextProblem(
      "implementation",
      { result: "implemented", ...fields, prEvidence: "" },
      { required: true, committed: true },
    ),
    "Result requires a non-empty prEvidence",
  );
});

test("a run without publication, a question, a blocker and a correction need no PR text", () => {
  for (const [phase, value, required] of [
    ["implementation", { result: "implemented" }, false],
    ["implementation", { result: "question", questions: ["?"] }, true],
    ["implementation", { result: "blocked", blocker: "x" }, true],
    ["correction", { result: "implemented" }, true],
  ] as const)
    assert.equal(
      pullRequestTextProblem(phase, value, { required, committed: true }),
      undefined,
    );
});

test("a review needs PR text when it committed, and only then", () => {
  const reviewed = { result: "reviewed", summary: "s" };
  assert.match(
    pullRequestTextProblem("review", reviewed, {
      required: true,
      committed: true,
    }) ?? "",
    /prSummary, prEvidence and prMergeDanger/u,
  );
  assert.equal(
    pullRequestTextProblem("review", reviewed, {
      required: true,
      committed: false,
    }),
    undefined,
  );
  assert.equal(
    pullRequestTextProblem("review", reviewed, {
      required: false,
      committed: true,
    }),
    undefined,
  );
});

test("a review that gives some of the fields must give all of them", () => {
  assert.equal(
    pullRequestTextProblem(
      "review",
      {
        result: "reviewed",
        prSummary: "x\n\n```text\nsave\n```",
        prEvidence: "y",
      },
      { required: false, committed: false },
    ),
    "Result requires a non-empty prMergeDanger",
  );
});

test("a prSummary without a fenced sketch is rejected with a message naming the sketch, in an implementation and a review", () => {
  const prose = { ...fields, prSummary: "Does a thing, in prose only." };
  assert.throws(
    () => renderPullRequestText(prose, { title: true }),
    /prSummary requires a fenced sketch/u,
  );
  assert.match(
    pullRequestTextProblem(
      "implementation",
      { result: "implemented", ...prose },
      { required: true, committed: true },
    ) ?? "",
    /prSummary requires a fenced sketch/u,
  );
  assert.match(
    pullRequestTextProblem(
      "review",
      { result: "reviewed", ...prose },
      { required: true, committed: true },
    ) ?? "",
    /prSummary requires a fenced sketch/u,
  );
});

test("a prSummary sketch must be a complete fence: unclosed or empty is rejected, longer fences and info strings pass", () => {
  const withSummary = (prSummary: string) => ({ ...fields, prSummary });
  for (const bad of [
    "A thing.\n\n```text\nsketch with no close",
    "A thing.\n\n```text\n```",
    "A thing.\n\n```\n\n   \n```",
    "A thing.\n\n````text\nsketch\n```",
  ])
    assert.throws(
      () => renderPullRequestText(withSummary(bad), { title: true }),
      /prSummary requires a fenced sketch.*closed/su,
      bad,
    );
  for (const good of [
    "A thing.\n\n```text\nsketch\n```",
    "A thing.\n\n````\nsketch with ``` inside\n````",
    "A thing.\n\n   ```mermaid\ngraph TD\n   ```",
  ])
    assert.doesNotThrow(
      () => renderPullRequestText(withSummary(good), { title: true }),
      good,
    );
});

test("a fenced prSummary passes, and Evidence and Merge Danger need no fence", () => {
  assert.doesNotThrow(() => renderPullRequestText(fields, { title: true }));
});
