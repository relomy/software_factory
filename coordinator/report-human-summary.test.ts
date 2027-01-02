// The fixed human summary above the collapsed sections of an ended-run report, at the `buildRunReport` seam.
import assert from "node:assert/strict";
import test from "node:test";
import { buildReviewCommentBody } from "./review-comment-body.ts";
import { parseRunComment } from "./run-comment.ts";
import { buildRunReport } from "./report.ts";
import type { loadFactoryConfig } from "./factory-config.ts";

const SESSION_PATH = "/Users/factory/.claude/projects/x/session.jsonl";

const base = {
  taskId: "task-1",
  startingCommit: "a".repeat(40),
  currentHead: "b".repeat(40),
  executionConfig: { modelSelection: { provider: "claude", model: "opus" } },
  history: [
    {
      phase: "implementation",
      status: "completed",
      modelObservations: [
        {
          status: "known",
          model: "claude-opus",
          provenance: {
            source: "claude-native-assistant",
            sessionId: "s1",
            sessionPath: SESSION_PATH,
          },
        },
      ],
    },
  ],
  implementationReport: { summary: `Did it. See ${SESSION_PATH}` },
  sourceGitDiff: { path: "/Users/factory/evidence/diff.patch", lines: 3 },
  checkAttempts: [{ attempt: 1, head: "b".repeat(40), result: "passed" }],
  publication: {
    branch: "factory/task-1",
    pullRequest: { number: 7, url: "https://example.invalid/pull/7" },
  },
};

const ENDS: [string, Record<string, unknown>, RegExp][] = [
  [
    "human-review",
    { status: "human-review" },
    /^\*\*Outcome:\*\* ✅ Ready for review$/u,
  ],
  [
    "human-review followed by the automatic review",
    { status: "human-review", automaticReviewFollows: true },
    /^\*\*Outcome:\*\* ✅ Implementation done; the automatic review is still to come$/u,
  ],
  [
    "needs-human",
    { status: "needs-human", reasonKind: "question", questions: ["Which?"] },
    /^\*\*Outcome:\*\* ⚠️ Needs you: .+/u,
  ],
  [
    "needs-human blocked",
    { status: "needs-human", reasonKind: "blocked", blocker: "No access" },
    /^\*\*Outcome:\*\* ⚠️ Needs you: .+/u,
  ],
  [
    "invalid title",
    {
      status: "needs-human",
      reasonKind: "invalid-pr-title",
      questions: ["Do not show"],
    },
    /^\*\*Outcome:\*\* ⚠️ Needs you: .+/u,
  ],
  [
    "failed",
    {
      status: "failed",
      error: "boom",
      questions: ["Stale question"],
      blocker: "Stale blocker",
    },
    /^\*\*Outcome:\*\* ❌ Failed: .+/u,
  ],
  [
    "checks-failed",
    {
      status: "checks-failed",
      checkAttempts: [{ attempt: 1, head: "b".repeat(40), result: "failed" }],
    },
    /^\*\*Outcome:\*\* ❌ Failed: checks did not pass$/u,
  ],
  [
    "timeout",
    { status: "failed", stopCode: "timeout", error: "deadline" },
    /^\*\*Outcome:\*\* ⏱ Timed out$/u,
  ],
];

// Read only the summary and any bullets before the first collapse.
const lead = (body: string) =>
  body.split("<details>")[0]!.trim().split("\n").slice(2);

for (const [name, change, outcome] of ENDS)
  test(`a ${name} report leads with the four summary lines and nothing else above the first details`, () => {
    const body = buildRunReport({ ...base, ...change } as never);
    const lines = body.split("\n");
    assert.match(lines[0]!, /^<!-- software-factory-run-report:task-1 -->$/u);
    assert.equal(lines[1], "");
    assert.match(lines[2]!, outcome);
    assert.match(lines[3]!, /^\*\*Your action:\*\* \S/u);
    assert.match(
      lines[4]!,
      /^\*\*Links:\*\* PR: https:\/\/example\.invalid\/pull\/7 · Actions run: /u,
    );
    assert.match(
      lines[5]!,
      /^\*\*Checks and review:\*\* (?:Factory )?Checks \w+ · Review: /iu,
    );
    if (!["needs-human", "needs-human blocked"].includes(name))
      assert.deepEqual(lead(body).slice(4), []);
  });

test("a saved question end shows three questions, an overflow count and all questions in What happened", () => {
  const body = buildRunReport({
    ...base,
    status: "needs-human",
    questions: ["Which?", "Why?", "When?", "Who?"],
  });
  const lines = lead(body);
  assert.match(lines[1]!, /Answer the questions below/u);
  assert.deepEqual(lines.slice(4).filter(Boolean), [
    "- Which?",
    "- Why?",
    "- When?",
    "1 more in the details.",
  ]);
  assert.match(
    body,
    /<summary>What happened<\/summary>[\s\S]+Questions:\n- Which\?\n- Why\?\n- When\?\n- Who\?/u,
  );
});

test("a blocked end shows the recorded blocker, including in What happened", () => {
  const body = buildRunReport({
    ...base,
    status: "needs-human",
    reasonKind: "blocked",
    blocker: "An account is required",
    questions: ["Unused question"],
  });
  assert.match(lead(body)[1]!, /Resolve the blocker below/u);
  assert.deepEqual(lead(body).slice(4).filter(Boolean), [
    "- An account is required",
  ]);
  assert.match(
    body,
    /<summary>What happened<\/summary>[\s\S]+could not resolve: An account is required/u,
  );
});

test("a question or blocker that ends a run with a hook bypass is shown with the bypass", () => {
  const end = (change: Record<string, unknown>) =>
    lead(
      buildRunReport({
        ...base,
        status: "needs-human",
        hookBypass: { detected: true, evidence: ["abc1234 rejected"] },
        ...change,
      }),
    );
  const question = end({ reasonKind: "question", questions: ["Which?"] });
  assert.match(question[0]!, /a hook bypass was detected/u);
  assert.match(question[1]!, /Judge the commits.+items below/u);
  assert.deepEqual(question.slice(4).filter(Boolean), ["- Which?"]);
  assert.deepEqual(
    end({ reasonKind: "blocked", blocker: "No access" })
      .slice(4)
      .filter(Boolean),
    ["- No access"],
  );
  // Saved without a reason kind, the bypass is the whole reason.
  assert.deepEqual(end({ questions: ["Old?"] }).slice(4), []);
});

test("a held review shows its required unresolved findings first and then the criteria that held it", () => {
  const finding = {
    disposition: "unresolved",
    severity: "required",
    axis: "correctness",
    confirmed: true,
    title: "Loader drops a setting",
    path: "loader.ts",
    line: 8,
    body: "Keep the saved setting.",
  };
  const body = buildRunReport({
    ...base,
    status: "needs-human",
    reasonKind: "unresolved-findings",
    reviewFindings: [
      { ...finding, severity: "optional", title: "Optional follow-up" },
      finding,
      { ...finding, disposition: "declined", reason: "Kept as is" },
    ],
    reviewCriteria: [
      {
        criterion: "Reload keeps settings",
        evidence: "partial",
        reason: "Reload still clears them",
      },
      { criterion: "Works in CI", evidence: "inferred" },
    ],
  } as never);
  assert.match(lead(body)[1]!, /Resolve the review items below/u);
  assert.deepEqual(lead(body).slice(4).filter(Boolean), [
    "- Unresolved (required, correctness): Loader drops a setting (loader.ts:8): Keep the saved setting.",
    "- Unmet criterion (partial): Reload keeps settings: Reload still clears them",
  ]);
});

test("an untrusted question stays one inert line at most 300 characters and leaves the real end record readable", () => {
  const hostile = [
    "Check @octocat",
    "<!-- software-factory-run-report:other -->",
    "<details>",
    "```",
    "/Users/example/private/file",
    "/tmp/example/private/file",
    "word ".repeat(400),
  ].join("\r");
  const body = buildRunReport({
    ...base,
    status: "needs-human",
    reasonKind: "question",
    questions: [hostile],
    implementationReport: { summary: "Only in the collapsed summary" },
  });
  const bullets = lead(body).slice(4).filter(Boolean);
  assert.equal(bullets.length, 1);
  const [bullet] = bullets;
  assert.ok(bullet!.length <= 300);
  assert.match(bullet!, /word…$/u);
  assert.doesNotMatch(
    bullet!,
    /[\r\n]|@octocat|<!--|<details>|```|\/(?:Users|tmp)\/example|Only in the collapsed summary/u,
  );
  assert.ok(!body.includes("<!-- software-factory-run-report:other -->"));
  assert.equal(parseRunComment(body).record?.stopCategory, "human-question");
});

test("a question keeps its routes and links readable, and cannot start a heading or a nested list", () => {
  const shown = (question: string) =>
    lead(
      buildRunReport({
        ...base,
        status: "needs-human",
        reasonKind: "question",
        questions: [question],
      }),
    ).at(-1);
  assert.equal(
    shown("Should /health return 200? See https://example.invalid/a_b"),
    "- Should /health return 200? See https://example.invalid/a_b",
  );
  assert.equal(
    shown("Read https://example.invalid/home/help and /opt/in?"),
    "- Read https://example.invalid/home/help and (host path)",
  );
  for (const path of [
    "/private/tmp/x/y.log",
    "/opt/service/run-state.json",
    "/Volumes/data/a",
  ])
    assert.equal(shown(`See ${path}`), "- See (host path)");
  assert.equal(shown("See file:///tmp/x/y.txt"), "- See file://(host path)");
  assert.equal(shown("See src/tmp/a.ts"), "- See src/tmp/a.ts");
  // A shell separator ends the address, so a path after it is cleaned.
  for (const separator of ["|", ";", ",", "&&"])
    assert.doesNotMatch(
      shown(`https://example.invalid/a${separator}/home/someone/bin/x`)!,
      /someone/u,
    );
  assert.equal(shown("# Which?"), "- \\# Which?");
  assert.equal(shown("- Which?"), "- \\- Which?");
  assert.equal(shown("1. Which?"), "- 1\\. Which?");
});

test("the Links line labels the pull request the same way with or without one", () => {
  const linksOf = (body: string) =>
    body.split("\n").find((line) => line.startsWith("**Links:**"));
  const without = buildRunReport({
    ...base,
    status: "human-review",
    publication: undefined,
  });
  assert.match(linksOf(without)!, /^\*\*Links:\*\* PR: none · /u);
});

test("a ready report names the factory checks and waits for CI before merge", () => {
  const lines = lead(buildRunReport({ ...base, status: "human-review" }));
  assert.deepEqual(
    [lines[1], lines[3]],
    [
      "**Your action:** Review the pull request. Merge it once any CI is green, or send it back.",
      "**Checks and review:** Factory checks passed · Review: none",
    ],
  );
});

test("the checks line names the configured checks that passed, shortening a long list", () => {
  const checksLine = (checkCommands: unknown) =>
    lead(
      buildRunReport({
        ...base,
        status: "human-review",
        executionConfig: { ...base.executionConfig, checkCommands },
      }),
    )[3];
  // The shape run-execution.ts saves: the `checks` of a loaded `.factory.json`.
  type Checks = Awaited<ReturnType<typeof loadFactoryConfig>>["checks"];
  const configured: Checks = ["npm run lint", "npm run test:contract"];
  // The six checks of this repository's `.factory.json`.
  const six: Checks = [
    "npm run lint",
    "npm run typecheck",
    "npm run boundaries",
    "npm run docs:paths",
    "npm run format:check",
    "npm run test:contract",
  ];
  const eight: Checks = ["a", "b", "c", "d", "e", "f", "g", "h"];
  assert.equal(
    checksLine(configured),
    "**Checks and review:** Factory checks passed (`npm run lint`, `npm run test:contract`) · Review: none",
  );
  assert.equal(
    checksLine(six),
    "**Checks and review:** Factory checks passed (`npm run lint`, `npm run typecheck`, `npm run boundaries`, `npm run docs:paths`, `npm run format:check`, `npm run test:contract`) · Review: none",
  );
  assert.equal(
    checksLine(eight),
    "**Checks and review:** Factory checks passed (`a`, `b`, `c`, `d`, `e`, `f` and 2 more) · Review: none",
  );
  assert.equal(
    checksLine(["echo `x` <!-- m -->\nnext"]),
    "**Checks and review:** Factory checks passed (``echo `x` <\\!-- m --> next``) · Review: none",
  );
  for (const absent of [undefined, [], "npm test", [1]])
    assert.equal(
      checksLine(absent),
      "**Checks and review:** Factory checks passed · Review: none",
    );
});

test("a long check command is cut at a whole character, never inside a surrogate pair", () => {
  const body = buildRunReport({
    ...base,
    status: "human-review",
    executionConfig: {
      ...base.executionConfig,
      checkCommands: [`${"x".repeat(78)}😀tail`],
    },
  });
  const line = lead(body)[3]!;
  assert.doesNotMatch(
    line,
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u,
  );
  assert.ok(line.includes(`${"x".repeat(78)}😀…`));
});

test("the Actions run link comes from the env the caller passes, not from the process", () => {
  const body = buildRunReport(
    { ...base, status: "human-review" },
    {
      GITHUB_SERVER_URL: "https://github.example",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "42",
    },
  );
  assert.match(
    body,
    /Actions run: https:\/\/github\.example\/o\/r\/actions\/runs\/42/u,
  );
  assert.match(
    buildRunReport({ ...base, status: "human-review" }),
    /Actions run: none/u,
  );
});

test("the report counts the open review items and counts process flags separately", () => {
  const inferred = {
    criterion: "Can configure the clock",
    evidence: "inferred",
    location: "clock.ts:1",
    reason: "only reachable through the live API",
  };
  for (const [review, openCount, wording] of [
    [{ reviewCriteria: [] }, 0, "0 to check before merging, 1 process flag"],
    [
      { reviewCriteria: [inferred] },
      1,
      "1 to check before merging, 3 process flags",
    ],
    [
      { reviewCriteria: [], reviewPrReview: true },
      0,
      "0 to check before merging",
    ],
  ] as const) {
    const state = {
      ...base,
      status: "human-review",
      reviewFindings: [],
      pullRequestReview: {
        targetBranch: "main",
        head: base.currentHead,
        mergeBase: base.startingCommit,
      },
      reviewGate: { held: false, testFileCheck: "unlisted" },
      ...review,
    };
    const comment = buildReviewCommentBody({
      marker: "<!-- review -->",
      state: state as never,
      published: { commit: base.currentHead },
      task: { id: base.taskId },
    });
    // A pull request review leaves out an empty list.
    assert.equal(
      comment.includes("**Check before merging:**"),
      !("reviewPrReview" in review),
    );
    const open =
      comment.split("**Check before merging:**")[1]?.split("<details>")[0] ??
      "";
    assert.equal(
      open.split("\n").filter((line) => line.startsWith("- ")).length,
      openCount,
    );
    const report = buildRunReport(state as never);
    assert.ok(report.split("\n")[5]!.includes(`Review: 0 fixes, ${wording} ·`));
  }
});

test("a review gate saved before the review flags existed prints no undefined", () => {
  const body = buildRunReport({
    ...base,
    status: "needs-human",
    reasonKind: "unresolved-findings",
    reviewFindings: [],
    reviewCriteria: [],
    reviewGate: {
      requiredUnresolved: 1,
      optionalDeclined: 0,
      inferredDeferred: 0,
      held: true,
    },
  } as never);
  assert.match(body, /Required findings unresolved: 1;/u);
  assert.doesNotMatch(body, /undefined/u);
});

test("a review of a pull request with no source issue says no acceptance criteria were checked in its summary line", () => {
  const line = (change: Record<string, unknown>) =>
    buildRunReport({
      ...base,
      status: "human-review",
      pullRequestReview: { number: 7 },
      ...change,
    } as never).split("\n")[5]!;
  assert.match(
    line({}),
    /No source issue was found; no acceptance criteria were checked$/u,
  );
  assert.doesNotMatch(
    line({ sourceAssociation: { repo: "o/r", issue: 12 } }),
    /No source issue/u,
  );
});

type Ended = Parameters<typeof buildRunReport>[0];

const declined = (title: string) => ({
  disposition: "declined" as const,
  severity: "optional" as const,
  axis: "standards" as const,
  confirmed: true,
  title,
  path: "a.ts",
  line: 1,
  body: "Body.",
  reason: "Kept as is",
});

// A finished review that did not hold the run: two criteria to act on, two declined findings and one inferred summary.
const readyWithItems: Ended = {
  ...base,
  status: "human-review",
  reviewFindings: [declined("First"), declined("Second")],
  reviewCriteria: [
    {
      criterion: "Runs under Seatbelt",
      evidence: "unverified",
      barrier: "human-step",
      location: "prune.ts:1",
      reason: "The test never ran",
    },
    {
      criterion: "Configures the clock",
      evidence: "inferred",
      location: "clock.ts:1",
      reason: "live API only",
    },
  ],
};

test("a ready report names three of the items it counted, in the order the count lists them, and how many more", () => {
  assert.deepEqual(lead(buildRunReport(readyWithItems)).slice(3), [
    "**Checks and review:** Factory checks passed · Review: 0 fixes, 4 to check before merging, 1 process flag",
    "",
    "- Could not verify (human-step): Runs under Seatbelt: The test never ran",
    "- Declined (optional, standards): First (a.ts:1): Kept as is",
    "- Declined (optional, standards): Second (a.ts:1): Kept as is",
    "",
    "1 more in the details.",
  ]);
});

test("a ready report with nothing to check, or one that is not yet ready, adds nothing under the summary lines", () => {
  for (const change of [
    { reviewFindings: [], reviewCriteria: [] },
    {
      reviewFindings: [{ ...declined("Fixed"), disposition: "fixed" as const }],
      reviewCriteria: [],
    },
    // Ready only once the automatic review has run.
    { automaticReviewFollows: true },
  ])
    assert.deepEqual(
      lead(buildRunReport({ ...readyWithItems, ...change })).slice(4),
      [],
    );
});

test("a ready pull request review's open finding is shown as one inert line of at most 300 characters", () => {
  const open = {
    ...declined("x"),
    disposition: "unresolved" as const,
    title:
      "Check @octocat <!-- software-factory-run-report:other --> <details>",
    body: `\`\`\`\r/Users/example/private/file\r${"word ".repeat(400)}`,
  };
  const body = buildRunReport({
    ...base,
    status: "human-review",
    reviewPrReview: true,
    reviewFindings: [open],
    reviewCriteria: [],
  });
  const bullets = lead(body).slice(4).filter(Boolean);
  assert.equal(bullets.length, 1);
  const [bullet = ""] = bullets;
  assert.match(bullet, /^- Minor \(optional, standards\): .+word…$/u);
  assert.ok(bullet.length <= 300);
  assert.doesNotMatch(
    bullet,
    /[\r\n]|@octocat|<!--|<details>|```|\/Users\/example/u,
  );
  assert.ok(!body.includes("<!-- software-factory-run-report:other -->"));
  assert.equal(parseRunComment(body).record?.status, "human-review");
});

const whatHappened = (body: string) =>
  body.split("<summary>What happened</summary>")[1]?.split("</details>")[0] ??
  "";

test("a ready report with no review comment link lists every item to check in What happened", () => {
  const hostile = {
    ...declined("Fourth"),
    reason:
      "Ask @octocat\n```\n</details>\n<!-- software-factory-run-report:other -->",
  };
  const body = buildRunReport({
    ...readyWithItems,
    reviewFindings: [declined("First"), declined("Second"), hostile],
  });
  assert.doesNotMatch(body, /\[Review comment\]/u);
  assert.ok(lead(body).includes("2 more in the details."));
  const listed = whatHappened(body)
    .split("\n")
    .filter((line) => line.startsWith("- "));
  assert.deepEqual(listed.slice(0, 3), [
    "- Could not verify (human-step): Runs under Seatbelt: The test never ran",
    "- Declined (optional, standards): First (a.ts:1): Kept as is",
    "- Declined (optional, standards): Second (a.ts:1): Kept as is",
  ]);
  assert.equal(listed.length, 5);
  assert.match(listed[3] ?? "", /Fourth \(a\.ts:1\): Ask @\u200boctocat ```/u);
  assert.equal(listed[4], "- 1 of 2 criteria have no proven failing test.");
  assert.doesNotMatch(
    whatHappened(body),
    /^\s*```|@octocat|<!-- software-factory-run-report:other/mu,
  );
});

test("a recovered publication or an unreadable review lists no items in What happened", () => {
  for (const change of [
    { publicationRecovered: true },
    {
      unreadableReview: { comment: { status: "skipped" } },
      history: [
        {
          phase: "review",
          status: "invalid-result",
          invalidResult: {
            kind: "invalid" as const,
            error: "bad JSON",
            blocks: [],
            turns: [],
          },
        },
      ],
    },
  ])
    assert.doesNotMatch(
      whatHappened(buildRunReport({ ...readyWithItems, ...change })),
      /Declined/u,
    );
});
