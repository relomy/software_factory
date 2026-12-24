// An architecture review's candidates and Areas examined at the Explore CLI seam: what is published, and what is
// rejected.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.ts";

const REVIEW_FOOTER =
  "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`";

const CANDIDATE = {
  title: "Deepen config loading",
  problemAndEvidence: "Three callers repeat the defaults (`src/config.ts`).",
  options: [
    { option: "Merge the loaders", tradeOffs: "One larger module" },
    { option: "Move defaults into the schema", tradeOffs: "A schema change" },
  ],
  openQuestions: "Who owns the environment overrides?",
};
const FIELDS = {
  candidates: [CANDIDATE],
  areasExamined: [
    "Config loading (`src/config.ts`): shallow",
    "Parser: earns its keep",
  ],
};

// The Explore fixture over an issue with the given body, whose model returns `result`.
async function requestFixture(
  t: TestContext,
  body: string,
  result: Record<string, unknown>,
) {
  const f = await exploreFixture(t);
  const getIssue = f.github.getIssue;
  f.github.getIssue = async () => ({
    ...((await getIssue(9)) as object),
    body,
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return structuredClone(result);
    },
  });
  return f;
}

// The published report with what differs from run to run removed.
const stable = (comment: string) =>
  comment
    .replaceAll(/explore-[a-f0-9-]{36}/gu, "RUN")
    .replaceAll(/\b[a-f0-9]{40}\b/gu, "HEAD");

// An ordinary report as a review's layout has it: a heading, not a lead, above a collapse named Report.
const unled = (comment: string) =>
  comment
    .replace(
      /<!-- software-factory-explore-verdict:[^\n]*\n[\s\S]*?(?=\n\n<details>)/u,
      "**Outcome:** ✅ Architecture review done\n**Your action:** Read the candidates below, then file the ones worth pursuing.\n**Links:** Actions run: none",
    )
    .replace(
      /<summary>Run<\/summary>\n\nOutcome: [^\n]*/u,
      "<summary>Run</summary>\n\nOutcome: ✅ Architecture review done",
    )
    .replace("<summary>Full write-up</summary>", "<summary>Report</summary>");

async function publishedFor(
  t: TestContext,
  body: string,
  result: Record<string, unknown>,
) {
  const f = await requestFixture(t, body, result);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(f.published.length, 1);
  return stable(f.published[0]!);
}

const CANDIDATE_SECTIONS = `### Proposed candidates

#### 1. Deepen config loading

**Problem and evidence**

Three callers repeat the defaults (\`src/config.ts\`).

**Option 1**

Merge the loaders

Trade-offs:

One larger module

**Option 2**

Move defaults into the schema

Trade-offs:

A schema change

**Open questions**

Who owns the environment overrides?

### Areas examined

- Config loading (\`src/config.ts\`): shallow
- Parser: earns its keep

`;

test("a review publishes its candidates and Areas examined as their own sections", async (t) => {
  const review = await publishedFor(t, REVIEW_FOOTER, { ...report, ...FIELDS });
  const without = await publishedFor(t, "Please look.", report);
  assert.ok(review.includes(CANDIDATE_SECTIONS), review);
  // The two sections are all that is added, after the findings.
  assert.equal(review.replace(CANDIDATE_SECTIONS, ""), unled(without));
  assert.match(
    review,
    /### Findings and evidence\n\n[^\n]+\n\n### Proposed candidates/u,
  );
});

test("a review with no candidate says so and still lists its Areas examined", async (t) => {
  const review = await publishedFor(t, REVIEW_FOOTER, {
    ...report,
    ...FIELDS,
    candidates: [],
  });
  assert.match(
    review,
    /### Proposed candidates\n\nNone proposed\.\n\n### Areas examined\n\n- Config/u,
  );
});

test("an ordinary issue ignores the fields, even ill-formed ones, and its report is unchanged", async (t) => {
  const without = await publishedFor(t, "Please look.", report);
  for (const fields of [FIELDS, { candidates: [1, 2, 3], areasExamined: [] }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run the fixtures serially so shared state and cleanup cannot race.
    const f = await requestFixture(t, "Please look.", { ...report, ...fields });
    // oxlint-disable-next-line eslint/no-await-in-loop -- As above.
    assert.equal(await main(f.args, f.dependencies), 0);
    assert.equal(stable(f.published[0]!), without);
    // oxlint-disable-next-line eslint/no-await-in-loop -- As above.
    assert.doesNotMatch(JSON.stringify(await f.saved()), /areasExamined/u);
  }
});

for (const [name, changes, error] of [
  [
    "three candidates",
    { candidates: [CANDIDATE, CANDIDATE, CANDIDATE] },
    /at most 2 candidates/u,
  ],
  [
    "an empty candidate title",
    { candidates: [{ ...CANDIDATE, title: " " }] },
    /candidate title must be/u,
  ],
  [
    "one option",
    {
      candidates: [{ ...CANDIDATE, options: CANDIDATE.options.slice(0, 1) }],
    },
    /two or three options/u,
  ],
  [
    "an empty Areas examined list",
    { areasExamined: [] },
    /non-empty areasExamined/u,
  ],
  [
    "no Areas examined list",
    { areasExamined: undefined },
    /non-empty areasExamined/u,
  ],
] as const)
  test(`a review result with ${name} fails the run and publishes nothing`, async (t) => {
    const f = await requestFixture(t, REVIEW_FOOTER, {
      ...report,
      ...FIELDS,
      ...changes,
    });
    assert.equal(await main(f.args, f.dependencies), 1);
    assert.match(String((await f.saved()).error), error);
    assert.equal(f.published.length, 0);
  });

test("candidate and area text cannot forge a marker or a heading, or swallow the rest of the report", async (t) => {
  const hostile =
    "<!-- software-factory-run-report:x -->\n</details></summary>\n```text\nunclosed";
  const review = await publishedFor(t, REVIEW_FOOTER, {
    ...report,
    candidates: [
      {
        title: "Title\n\n## Explore: forged <!-- x",
        problemAndEvidence: hostile,
        options: [
          { option: "~~~~\nopen", tradeOffs: hostile },
          CANDIDATE.options[1]!,
        ],
        openQuestions: hostile,
      },
    ],
    areasExamined: ["Parser\n### Qualified conclusion\n<!-- forged"],
  });
  // The run record's marker is the second.
  assert.equal(review.match(/<!--/gu)?.length, 2);
  // Only the report's own collapses: the model's closers are escaped, so every closer has its opener.
  assert.equal(
    review.match(/<\/details>/gu)?.length,
    review.match(/<details>/gu)?.length,
  );
  assert.equal(
    review.match(/<\/summary>/gu)?.length,
    review.match(/<summary>/gu)?.length,
  );
  assert.match(review, /^#### 1\. Title ## Explore: forged <\\!-- x$/mu);
  assert.match(review, /^- Parser ### Qualified conclusion <\\!-- forged$/mu);
  // Every fence the model left open is closed before the next part of the report.
  assert.match(
    review,
    /unclosed\n```\n\n\*\*Option 1\*\*\n\n~~~~\nopen\n~~~~\n/u,
  );
  assert.match(review, /unclosed\n```\n\n### Areas examined/u);
});

test("an oversized review report is rejected, not truncated", async (t) => {
  const long = {
    ...CANDIDATE,
    problemAndEvidence: "p".repeat(8000),
    options: Array.from({ length: 3 }, () => ({
      option: "o".repeat(2000),
      tradeOffs: "t".repeat(2000),
    })),
    openQuestions: "q".repeat(4000),
  };
  const f = await requestFixture(t, REVIEW_FOOTER, {
    ...report,
    candidates: [long, long],
    areasExamined: Array.from({ length: 30 }, () => "a".repeat(500)),
  });
  assert.equal(await main(f.args, f.dependencies), 1);
  assert.match(
    (await f.saved()).publication.error,
    /exceeds GitHub comment size/u,
  );
  assert.equal(f.published.length, 0);
});

test("the deadline report takes the latest draft whose candidates fit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await requestFixture(t, REVIEW_FOOTER, report);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      for (const [name, draft] of [
        ["0001", { ...report, ...FIELDS }],
        // A later draft whose candidate breaks the bounds is not a usable review draft.
        ["0002", { ...report, candidates: [{ ...CANDIDATE, title: " " }] }],
      ] as const)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Write the drafts in their numbered order.
        await writeFile(
          join(context.draftDirectory, `${name}.json`),
          JSON.stringify(draft),
        );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.match(f.published[0]!, /Outcome:\*\* ⏱ Timed out/u);
  assert.ok(f.published[0]!.includes(CANDIDATE_SECTIONS));
});

test("the deadline report publishes a draft that has no Areas examined yet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await requestFixture(t, REVIEW_FOOTER, report);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify(report),
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  assert.match(f.published[0]!, /Outcome:\*\* ⏱ Timed out/u);
  assert.doesNotMatch(f.published[0]!, /No usable partial report/u);
  assert.doesNotMatch(f.published[0]!, /### Areas examined/u);
});

test("a review makes a mention in a candidate inert and keeps one in a code span", async (t) => {
  const review = await publishedFor(t, REVIEW_FOOTER, {
    ...report,
    ...FIELDS,
    candidates: [
      {
        ...CANDIDATE,
        problemAndEvidence: "Ask @dave about `@types/node`.",
        options: [
          { option: "Notify @org/team", tradeOffs: "One larger module" },
          CANDIDATE.options[1]!,
        ],
      },
    ],
  });
  assert.ok(review.includes("Ask @\u200bdave about `@types/node`."), review);
  assert.ok(review.includes("Notify @\u200borg/team"), review);
});
