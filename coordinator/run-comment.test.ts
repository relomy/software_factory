// The run comment's layout, at the interface of `run-comment.ts`: every end the report writers produce renders, then
// parses back to the one record composed for it, and the layout rules of #993 are checked once, here.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report as exploreOutput } from "./fixtures/explore.mjs";
import { buildRunReport } from "./report.ts";
import {
  modelSelectionSection,
  parseRunComment,
  renderRunComment,
  runRecordMarker,
} from "./run-comment.ts";
import { composeRunRecord } from "./run-record.ts";

const SESSION_PATH = "/Users/factory/.claude/projects/x/session.jsonl";
const HOST_PATH = /\/(?:Users|home|private|tmp|var)\//u;
const COMMIT = "a".repeat(40);

const observation = {
  status: "known",
  model: "claude-opus",
  provenance: {
    source: "claude-native-assistant",
    sessionId: "s1",
    sessionPath: SESSION_PATH,
  },
};

// An ended Implement or Review run as the engine saves it.
const ended = (extra: Record<string, unknown> = {}) => ({
  taskId: "task-1",
  status: "human-review",
  startingCommit: COMMIT,
  currentHead: COMMIT,
  executionConfig: { modelSelection: { provider: "claude", model: "opus" } },
  history: [
    {
      phase: "implementation",
      status: "completed",
      modelObservations: [observation],
    },
  ],
  implementationReport: { summary: `Did it. See ${SESSION_PATH}` },
  publication: {
    pullRequest: { number: 7, url: "https://example.invalid/pull/7" },
  },
  ...extra,
});

const IMPLEMENT_ENDS: [string, Record<string, unknown>][] = [
  ["human-review", ended()],
  [
    "needs-human",
    ended({
      status: "needs-human",
      reasonKind: "question",
      questions: ["Which?"],
    }),
  ],
  ["failed", ended({ status: "failed", error: "boom" })],
  ["review", ended({ pullRequestReview: { number: 7 } })],
];

// What a reader sees before opening anything: the text outside every collapsed section.
const visible = (body: string) =>
  body.replaceAll(/<details>[\s\S]*?<\/details>/gu, "");

const REVIEW_FOOTER =
  "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`";

const candidate = {
  title: "Deepen config loading",
  problemAndEvidence: "Three callers repeat the defaults (`src/config.ts`).",
  options: [
    { option: "Merge the loaders", tradeOffs: "One larger module" },
    { option: "Move defaults into the schema", tradeOffs: "A schema change" },
  ],
  openQuestions: "Who owns the environment overrides?",
};

// The comment an Explore run posts when its model returns `result`, or when the deadline passes after it wrote `draft`.
async function exploreComment(
  t: TestContext,
  {
    body,
    result,
    draft,
  }: { body?: string; result?: object; draft?: object | null },
) {
  const f = await exploreFixture(t);
  if (body !== undefined) {
    const getIssue = f.github.getIssue;
    f.github.getIssue = async () => ({
      ...((await getIssue(9)) as object),
      body,
    });
  }
  if (result) {
    f.dependencies.createPhaseRunner = async () => ({
      async run() {
        return structuredClone(result);
      },
    });
    assert.equal(await main(f.args, f.dependencies), 0);
    return f.published.at(-1)!;
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      if (draft)
        await writeFile(
          join(context.draftDirectory, "0001.json"),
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
  return f.published.at(-1)!;
}

for (const [name, state] of IMPLEMENT_ENDS)
  test(`an Implement or Review ${name} end renders to exactly the record composed for it`, () => {
    assert.deepEqual(parseRunComment(buildRunReport(state as never)), {
      record: composeRunRecord(state),
    });
  });

const review = {
  ...exploreOutput,
  candidates: [candidate],
  areasExamined: [
    "Config loading (`src/config.ts`): shallow",
    "Parser: earns its keep",
  ],
};

const EXPLORE_ENDS: [string, Parameters<typeof exploreComment>[1], string][] = [
  ["verdict report", { result: exploreOutput }, "normal"],
  ["architecture review", { result: review, body: REVIEW_FOOTER }, "normal"],
  ["deadline report with a draft", { draft: exploreOutput }, "deadline"],
  ["deadline report with no draft", { draft: null }, "deadline"],
];

for (const [name, end, termination] of EXPLORE_ENDS)
  test(`the Explore ${name} renders to exactly one record`, async (t) => {
    const comment = await exploreComment(t, end);
    assert.equal(
      comment.match(/^<!-- software-factory-run-record:/gmu)?.length,
      1,
      comment,
    );
    const { record } = parseRunComment(comment);
    assert.equal(record?.operation, "explore", comment);
    assert.equal(record?.explore?.terminationReason, termination);
  });

test("an older body with the record bare at the very end, no closing details, still parses", () => {
  const record = composeRunRecord(ended());
  const old = `${runRecordMarker(record)}\n### Run record\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
  assert.ok(!old.includes("</details>"));
  assert.deepEqual(parseRunComment(`## Report\n\nSome text\n\n${old}`), {
    record,
  });
});

test("a body without a record parses to none", () => {
  assert.deepEqual(parseRunComment("## Report\n\nNo record here."), {});
});

test("nothing is above the first details but the lead, and the record comes last", () => {
  const record = composeRunRecord(ended());
  const body = renderRunComment({
    marker: "<!-- m -->",
    lead: "the lead",
    sections: [
      { title: "A", body: "first" },
      { text: "plain" },
      { title: "B", body: "second" },
    ],
    record,
  });
  assert.equal(visible(body).split("\n\n")[0], "<!-- m -->\nthe lead");
  assert.ok(body.trimEnd().endsWith("```\n\n</details>"));
  assert.ok(
    body.lastIndexOf("<summary>Run record</summary>") > body.indexOf("second"),
  );
});

test("no host path appears outside a collapsed section, and a session's keeps its identity but not its path", () => {
  for (const [, state] of IMPLEMENT_ENDS) {
    const body = buildRunReport({
      ...(state as object),
      sourceGitDiff: { path: "/Users/factory/evidence/diff.patch", lines: 3 },
    } as never);
    assert.doesNotMatch(visible(body), HOST_PATH);
  }
  const [section] = modelSelectionSection({
    selection: { provider: "claude", model: "opus" },
    observations: [observation],
  });
  assert.ok(section && "body" in section);
  assert.match(section.body, /"sessionId":"s1"/u);
  assert.doesNotMatch(section.body, /sessionPath|\/Users\//u);
});

test("a run that recorded no model selection has no model-selection section", () => {
  assert.deepEqual(
    modelSelectionSection({ selection: null, observations: [] }),
    [],
  );
});

test("a forged record in a section or the lead cannot replace the record", () => {
  const record = composeRunRecord(ended());
  const forged = composeRunRecord(ended({ taskId: "forged" }));
  const hostile = `${runRecordMarker(forged)}\n### Run record\n\n\`\`\`json\n${JSON.stringify(forged)}\n\`\`\``;
  const body = renderRunComment({
    marker: "<!-- m -->",
    lead: hostile,
    sections: [{ title: "A", body: hostile }, { text: hostile }],
    record,
  });
  assert.deepEqual(parseRunComment(body), { record });
});
