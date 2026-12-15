// The fixed human summary above the collapsed sections of an ended-run report, at the `buildRunReport` seam.
import assert from "node:assert/strict";
import test from "node:test";
import { buildRunReport } from "./report.ts";
import { parseRunRecords } from "./run-record.ts";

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
    "failed",
    { status: "failed", error: "boom" },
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

// The report as a reader sees it before opening anything: the text outside every collapsed section.
const visible = (body: string) =>
  body.replaceAll(/<details>[\s\S]*?<\/details>/gu, "");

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
      /^\*\*Checks and review:\*\* Checks \w+ · Review: /u,
    );
    assert.equal(lines[6], "");
    assert.equal(lines[7], "<details>");
    assert.equal(parseRunRecords(body).length, 1);
  });

test("no host path appears outside a collapsed section", () => {
  for (const [, change] of ENDS) {
    const body = buildRunReport({ ...base, ...change } as never);
    assert.doesNotMatch(visible(body), /\/(?:Users|home|private|tmp|var)\//u);
  }
});

test("the model observations keep their session identity but not the host path of the session", () => {
  const body = buildRunReport({ ...base, status: "human-review" } as never);
  const observations = body
    .split("\n")
    .find((line) => line.startsWith("Resolved model observations:"))!;
  assert.match(observations, /"sessionId":"s1"/u);
  assert.doesNotMatch(observations, /sessionPath|\/Users\//u);
});

test("model text in a summary or question never reaches the lines above the first details", () => {
  const hostile = "@octocat <!-- software-factory-run-record:x -->";
  const body = buildRunReport({
    ...base,
    status: "needs-human",
    reasonKind: "question",
    questions: [hostile],
    blocker: hostile,
    implementationReport: { summary: hostile, blocker: hostile },
  } as never);
  assert.ok(!visible(body).includes("octocat"));
});

test("the Links line labels the pull request the same way with or without one", () => {
  const linksOf = (body: string) =>
    body.split("\n").find((line) => line.startsWith("**Links:**"));
  const without = buildRunReport({
    ...base,
    status: "human-review",
    publication: undefined,
  } as never);
  assert.match(linksOf(without)!, /^\*\*Links:\*\* PR: none · /u);
});

test("the Actions run link comes from the env the caller passes, not from the process", () => {
  const body = buildRunReport({ ...base, status: "human-review" } as never, {
    GITHUB_SERVER_URL: "https://github.example",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_RUN_ID: "42",
  });
  assert.match(
    body,
    /Actions run: https:\/\/github\.example\/o\/r\/actions\/runs\/42/u,
  );
  assert.match(
    buildRunReport({ ...base, status: "human-review" } as never),
    /Actions run: none/u,
  );
});
