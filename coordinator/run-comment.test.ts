// The run comment's layout, at the interface of `run-comment.ts`: every end the report writers produce renders, then
// parses back to the one record composed for it, and the layout rules of #993 are checked once, here.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture, type PhaseContext } from "./explore-fixtures.ts";
import { report as exploreOutput } from "./fixtures/explore.ts";
import {
  buildRunReport,
  exploreSummaryLines,
  humanSummaryLines,
} from "./report.ts";
import { VERDICTS } from "./result-shape.ts";
import {
  modelSelectionSection,
  parseRunComment,
  renderRunComment,
  timesLine,
  tokensLine,
} from "./run-comment.ts";
import {
  composeRunRecord,
  RUN_RECORD_MARKER_PREFIX,
  type RunRecord,
  type RunRecordCost,
} from "./run-record.ts";

const SESSION_PATH = "/Users/factory/.claude/projects/x/session.jsonl";
const HOST_PATH = /\/(?:Users|home|private|tmp|var)\//u;
const COMMIT = "a".repeat(40);

// The marker line a record's block opens with, written out so a test can build a body the module would not.
const markerOf = (record: RunRecord) =>
  `<!-- ${RUN_RECORD_MARKER_PREFIX}${record.runId ?? record.taskId} -->`;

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
  // The clock moves only when the test moves it, so the record's seconds are the same each time.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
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
        t.mock.timers.tick(90_000);
        return structuredClone(result);
      },
    });
    assert.equal(await main(f.args, f.dependencies), 0);
    return f.published.at(-1)!;
  }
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

// The comments below were rendered by the writers as they were before this module (origin/main at 69d736d0) from these
// same inputs, so a layout change shows as a diff against them. An Explore run's id and starting revision are fresh each
// run and stand as placeholders.
const GOLDEN = new URL("./fixtures/run-comment/", import.meta.url);
// `UPDATE_GOLDEN=1` rewrites a golden on purpose; the change shows in the diff.
const golden = async (name: string, actual?: string) => {
  if (process.env.UPDATE_GOLDEN && actual !== undefined)
    await writeFile(new URL(name, GOLDEN), actual);
  return readFile(new URL(name, GOLDEN), "utf8");
};
const withPlaceholders = (comment: string) => {
  const runId =
    /^<!-- software-factory-explore:(explore-[0-9a-f-]{36}) -->/u.exec(
      comment,
    )?.[1];
  const head = /Starting revision: ([0-9a-f]{40})/u.exec(comment)?.[1];
  assert.ok(runId && head, comment);
  return comment
    .replaceAll(runId, "<RUN-ID>")
    .replaceAll(head, "<STARTING-REVISION>");
};

test("the Implement human-review comment is byte-identical to the one before the module", async () => {
  const actual = buildRunReport(ended());
  assert.equal(actual, await golden("implement-human-review.txt", actual));
});

test("the Review comment is byte-identical to the one before the module", async () => {
  const actual = buildRunReport(ended({ pullRequestReview: { number: 7 } }));
  assert.equal(actual, await golden("review-pr.txt", actual));
});

test("the Explore partial report is byte-identical to the one before the module", async (t) => {
  const actual = withPlaceholders(
    await exploreComment(t, { draft: exploreOutput }),
  );
  assert.equal(actual, await golden("explore-partial.txt", actual));
});

test("the Explore deadline report is byte-identical to the one before the module", async (t) => {
  const actual = withPlaceholders(await exploreComment(t, { draft: null }));
  assert.equal(actual, await golden("explore-deadline.txt", actual));
});

test("the architecture-review Explore report is byte-identical to the one before the module", async (t) => {
  const actual = withPlaceholders(
    await exploreComment(t, { result: review, body: REVIEW_FOOTER }),
  );
  assert.equal(actual, await golden("explore-architecture-review.txt", actual));
});

// One golden per verdict: each opens with the shared summary and shows no raw JSON above the run record.
for (const verdict of VERDICTS)
  test(`the Explore ${verdict} comment opens with the shared summary and matches its golden`, async (t) => {
    const raw = await exploreComment(t, {
      result: {
        ...exploreOutput,
        verdict,
        verdictReason: "The reason.",
        keyPoints: ["First point"],
      },
    });
    const actual = withPlaceholders(raw);
    assert.equal(
      actual,
      await golden(`explore-verdict-${verdict}.txt`, actual),
    );
    const lines = actual.split("\n");
    assert.deepEqual(
      lines.slice(2, 5).map((line) => line.replace(/:\*\*.*/u, ":**")),
      ["**Outcome:**", "**Your action:**", "**Links:**"],
    );
    const { record } = parseRunComment(raw);
    const beforeRecord = actual.slice(0, actual.indexOf("<summary>Run record"));
    assert.doesNotMatch(beforeRecord, /[{][ ]*"|\[\{|"mode":/u);
    assert.equal(record?.explore?.terminationReason, "normal");
  });

test("an Explore comment's summary lines come from the shared function, not a copy", async () => {
  const source = await readFile(
    new URL("./explore/report.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\*\*(Outcome|Your action|Links)/u);
  assert.match(source, /exploreSummaryLines/u);
  const shared = exploreSummaryLines({ verdict: "needs-decision" }, {});
  const implemented = humanSummaryLines(ended() as never, {});
  for (const at of [0, 1, 2])
    assert.equal(shared[at]!.split(":**")[0], implemented[at]!.split(":**")[0]);
});

test("the markers of a new Explore comment read as they did", async (t) => {
  const comment = await exploreComment(t, {
    result: {
      ...exploreOutput,
      verdict: "needs-info",
      verdictReason: "R",
      keyPoints: ["K"],
    },
  });
  assert.match(
    comment,
    /^<!-- software-factory-explore:explore-[0-9a-f-]{36} -->\n<!-- software-factory-explore-verdict:needs-info -->\n\*\*Outcome:\*\*/u,
  );
});

for (const verdict of VERDICTS)
  test(`the Run section of the ${verdict} comment shows the outcome the summary shows`, async (t) => {
    const comment = await exploreComment(t, {
      result: {
        ...exploreOutput,
        verdict,
        verdictReason: "R",
        keyPoints: ["K"],
      },
    });
    const outcome = /^\*\*Outcome:\*\* (.*)$/mu.exec(comment)?.[1];
    assert.ok(outcome, comment);
    assert.ok(
      comment.includes(`<summary>Run</summary>\n\nOutcome: ${outcome}\n`),
      comment,
    );
    assert.doesNotMatch(comment, /inconclusive|PARTIAL|\bcomplete\b\n\nRun:/u);
  });

test("an older body with the record bare at the very end, no closing details, still parses", () => {
  const record = composeRunRecord(ended());
  const old = `${markerOf(record)}\n### Run record\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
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
  assert.match(section.body, /session s1/u);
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
  const hostile = `${markerOf(forged)}\n### Run record\n\n\`\`\`json\n${JSON.stringify(forged)}\n\`\`\``;
  const body = renderRunComment({
    marker: "<!-- m -->",
    lead: hostile,
    sections: [{ title: "A", body: hostile }, { text: hostile }],
    record,
  });
  assert.deepEqual(parseRunComment(body), { record });
});

test("the report shows how many model commands ran and failed, and keeps the session path out", () => {
  const commands = [
    { command: "git status", exitCode: 0, error: false },
    { command: "cat <<EOF > /Users/factory/x", exitCode: 2, error: true },
  ];
  const body = buildRunReport(
    ended({
      history: [
        {
          phase: "implementation",
          status: "completed",
          modelCommands: [{ sessionPath: SESSION_PATH, commands }],
        },
      ],
      implementationReport: { summary: "Did it." },
    }),
  );
  assert.match(body, /<summary>Model commands: 2, 1 failed<\/summary>/u);
  assert.match(body, /exit 2: cat <<EOF > ~\/x/u);
  assert.doesNotMatch(body, /session\.jsonl|sessionPath/u);
  assert.doesNotMatch(visible(body), HOST_PATH);
  assert.ok(parseRunComment(body).record);
});

test("the Implement comment with model commands is byte-identical to its golden", async () => {
  const body = buildRunReport(
    ended({
      history: [
        {
          phase: "implementation",
          status: "completed",
          modelObservations: [observation],
          modelCommands: [
            {
              provider: "claude",
              sessionPath: SESSION_PATH,
              commands: [
                { command: "git status", exitCode: 0, error: false },
                { command: "npx husky", exitCode: 127, error: true },
                { command: "cat <<EOF", error: true },
              ],
              usage: {
                input: 240000,
                output: 45000,
                cacheRead: 980000,
                cacheWrite: 15000,
                peakContext: 140000,
              },
            },
          ],
        },
      ],
    }),
  );
  assert.equal(body, await golden("implement-model-commands.txt", body));
});

const reportWithCommands = (records: unknown[]) =>
  buildRunReport(
    ended({
      history: [
        {
          phase: "implementation",
          status: "completed",
          modelCommands: records,
        },
      ],
      implementationReport: { summary: "Did it." },
    }),
  );
const failing = (command: string) => ({
  commands: [{ command, exitCode: 1, error: true }],
});
const count = (body: string, pattern: RegExp) =>
  body.match(pattern)?.length ?? 0;
const commandsSectionOf = (body: string) =>
  /<details>\n<summary>Model commands[\s\S]*?\n\n<\/details>/u.exec(
    body,
  )?.[0] ?? "";

test("command text the model controls cannot forge a marker, close a section or mention anyone", () => {
  const forged = composeRunRecord(ended({ taskId: "forged" }));
  const command = [
    "echo",
    markerOf(forged),
    "<!-- software-factory-run-report:other-task -->",
    "```",
    "</details>",
    "<details><summary>x</summary>",
    "### Run record",
    "@octocat",
  ].join(" ");
  const quiet = reportWithCommands([failing("echo")]);
  const body = reportWithCommands([failing(command)]);
  for (const pattern of [/<!--/gu, /<details>/gu, /<\/details>/gu])
    assert.equal(count(body, pattern), count(quiet, pattern), `${pattern}`);
  // The mention sits inside the fence, where it does not notify, and is copied as written.
  const outside = body.replace(/^(`{3,})text\n[\s\S]*?\n\1$/gmu, "");
  assert.doesNotMatch(outside, /@\w/u);
  assert.match(body, / @octocat\n/u);
  assert.deepEqual(parseRunComment(body), parseRunComment(quiet));
  assert.ok(parseRunComment(body).record);
});

test("a path named root is not a home directory, and a root home is", () => {
  const section = commandsSectionOf(
    reportWithCommands([
      failing("ls /srv/root/x /root/y a=/root:/root.d x=/root"),
    ]),
  );
  assert.match(section, /\/srv\/root\/x/u);
  assert.match(section, /ls \/srv\/root\/x ~\/y a=~:\/root\.d x=~/u);
});

test("the subagent footer is printed for Claude sessions only", () => {
  const record = (provider: string) =>
    commandsSectionOf(
      reportWithCommands([{ provider, ...failing("npm test") }]),
    );
  assert.match(record("claude"), /Commands run by subagents/u);
  assert.doesNotMatch(record("codex"), /Commands run by subagents/u);
});

test("host paths in command text are replaced, whatever the platform", () => {
  const body = reportWithCommands([
    failing(
      "cat /Users/me/a /home/me/b /root/c /private/var/folders/ab/cd12/T/d /var/folders/ab/cd12/T/e",
    ),
  ]);
  const section = commandsSectionOf(body);
  assert.match(section, /exit 1: cat /u);
  assert.doesNotMatch(section, /\/(?:Users|home|root|private|var)\//u);
  assert.doesNotMatch(section, /\b(?:me|ab\/cd12)\b/u);
});

test("a session whose commands could not be read is not shown as having run none", () => {
  const all = commandsSectionOf(
    reportWithCommands([{ commands: [], unavailable: true }]),
  );
  assert.match(all, /<summary>Model commands: unavailable<\/summary>/u);
  assert.match(all, /command record unavailable for this run/iu);
  const some = commandsSectionOf(
    reportWithCommands([
      { commands: [], unavailable: true },
      failing("npm test"),
    ]),
  );
  assert.match(some, /<summary>Model commands: 1, 1 failed<\/summary>/u);
  assert.match(some, /command record unavailable for part of this run/iu);
});

test("a run whose model ran no commands has no model-commands section", () => {
  assert.equal(commandsSectionOf(reportWithCommands([{ commands: [] }])), "");
});

test("the Run section's token line reads the record's cost", () => {
  const line = (run: RunRecordCost["run"]) => tokensLine({ run, phases: [] });
  assert.equal(
    line({
      input: 240000,
      output: 45000,
      cacheRead: 980000,
      cacheWrite: 15000,
      peakContext: 140000,
    }),
    "Tokens: 1.2M in (980k cached) · 45k out · peak context 140k",
  );
  assert.equal(
    line({
      input: 3,
      output: 950,
      cacheRead: 9500,
      cacheWrite: 0,
      peakContext: 9503,
    }),
    "Tokens: 9.5k in (9.5k cached) · 950 out · peak context 9.5k",
  );
  assert.equal(line("not-reported"), "Tokens: not reported");
});

test("a token line says how many phases reported when some did not", () => {
  const tokens = {
    input: 1000,
    output: 500,
    cacheRead: 0,
    cacheWrite: 0,
    peakContext: 1000,
  };
  const cost: RunRecordCost = {
    run: tokens,
    phases: [
      { name: "implementation", attempt: 1, tokens },
      { name: "review", attempt: 1, tokens: "not-reported" },
      { name: "checks", attempt: 1, tokens: "not-reported" },
    ],
  };
  assert.equal(
    tokensLine(cost),
    "Tokens: 1k in (0 cached) · 500 out · peak context 1k (1 of 2 phases reported)",
  );
  assert.doesNotMatch(
    tokensLine({ ...cost, phases: [cost.phases[0]!] }),
    /phases reported/u,
  );
});

test("a token line does not count checks, which run no model, so a run whose model phases all reported has no count", () => {
  const tokens = {
    input: 1000,
    output: 500,
    cacheRead: 0,
    cacheWrite: 0,
    peakContext: 1000,
  };
  const line = tokensLine({
    run: tokens,
    phases: [
      { name: "implementation", attempt: 1, tokens },
      { name: "review", attempt: 1, tokens },
      { name: "checks", attempt: 1, tokens: "not-reported" },
    ],
  });
  assert.equal(line, "Tokens: 1k in (0 cached) · 500 out · peak context 1k");
  assert.doesNotMatch(line, /phases reported/u);
});

test("a token line still counts a model phase that did not report, beside checks", () => {
  const tokens = {
    input: 1000,
    output: 500,
    cacheRead: 0,
    cacheWrite: 0,
    peakContext: 1000,
  };
  const line = tokensLine({
    run: tokens,
    phases: [
      { name: "implementation", attempt: 1, tokens },
      { name: "review", attempt: 1, tokens: "not-reported" },
      { name: "checks", attempt: 1, tokens: "not-reported" },
      { name: "checks", attempt: 2, tokens: "not-reported" },
    ],
  });
  assert.equal(
    line,
    "Tokens: 1k in (0 cached) · 500 out · peak context 1k (1 of 2 phases reported)",
  );
});

test("the Run section's time line says a missing time is not recorded, never zero", () => {
  const line = (queuedSeconds: number | null, runSeconds: number | null) =>
    timesLine({ queuedSeconds, runSeconds });
  assert.equal(line(2700, 754), "Queue wait: 45m 0s · Run time: 12m 34s");
  assert.equal(line(0, 3725), "Queue wait: 0s · Run time: 1h 2m 5s");
  assert.equal(
    line(null, null),
    "Queue wait: not recorded · Run time: not recorded",
  );
});
