// What the report says about the task's workspace: every task commit by the phase that made it, the task branch and
// its head, and the sandbox hooks and Sandcastle ignore outcomes. Fake runner and tracker client; never GitHub.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import {
  FIXED,
  fakeClient,
  HEAD,
  NEXT,
  reportOptions,
  runner,
  task,
  withState,
  type ReportRun,
} from "./report-fixtures.ts";

// What the review test reads of the saved run.
interface SavedHistory {
  history: { phase: string; modelWork: { head: string } }[];
}

const completed = (phase: string, result: unknown) => ({
  phase,
  status: "completed",
  result,
});

test("report names every task commit by the phase that made it, and the final head", () => {
  const IMPLEMENTED = "3".repeat(40);
  const REVIEWER = "4".repeat(40);
  const CORRECTED = "5".repeat(40);
  const body = buildRunReport({
    taskId: "reviewer-commit-task",
    status: "human-review",
    startingCommit: HEAD,
    currentHead: CORRECTED,
    checkAttempts: [{ attempt: 1, head: CORRECTED, result: "passed" }],
    history: [
      completed("implementation", { result: "implemented", head: IMPLEMENTED }),
      completed("review", {
        result: "reviewed",
        reviewedHead: IMPLEMENTED,
        head: REVIEWER,
      }),
      completed("correction", { result: "implemented", head: CORRECTED }),
    ],
  } as RunReportState);
  const commits = body
    .split("\n")
    .filter((line) => /^- \w+ commit: /.test(line));
  assert.deepEqual(commits, [
    `- Starting commit: ${HEAD}`,
    `- Implementation commit: ${IMPLEMENTED}`,
    `- Reviewer commit: ${REVIEWER}`,
    `- Correction commit: ${CORRECTED}`,
    `- Result commit: ${CORRECTED}`,
  ]);
});

test("report names no reviewer commit when the reviewer left the head unchanged", () => {
  const body = buildRunReport({
    taskId: "review-no-commit-task",
    status: "human-review",
    startingCommit: HEAD,
    currentHead: NEXT,
    checkAttempts: [{ attempt: 1, head: NEXT, result: "passed" }],
    history: [
      completed("implementation", { result: "implemented", head: NEXT }),
      // finalReview() and the runner record the unchanged head as the review result head.
      completed("review", {
        result: "reviewed",
        reviewedHead: NEXT,
        head: NEXT,
      }),
    ],
  } as RunReportState);
  assert.doesNotMatch(body, /Reviewer commit/);
});

const sandcastleConfig = {
  runner: "sandcastle",
  model: "gpt-6-luna",
  branch: "factory/issue-44",
  checkCommands: [],
};

test("a run that failed at the guard after the model committed reports its summary, branch and head", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await assert.rejects(
      runTask(
        task,
        runner({
          implementation: () => {
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: ["refs/tags/planted: created at abc"],
              modelWork: {
                head: NEXT,
                summary: "Added the loader.",
                choices: ["Chose YAML over JSON."],
              },
            });
          },
        }),
        dir,
        { ...reportOptions(client), executionConfig: sandcastleConfig },
      ),
      /source git data changed/,
    );
    const body = client.comments[0]!.body;
    assert.match(body, /technical failure/i);
    assert.match(body, /Added the loader\./);
    assert.match(body, /Chose YAML over JSON\./);
    assert.doesNotMatch(body, /no summary was provided/i);
    assert.match(body, new RegExp(`- Implementation commit: ${NEXT}`));
    assert.match(
      body,
      new RegExp(`- Task branch: factory/issue-44 at ${NEXT}`),
    );
    assert.match(body, /implementation: failed/);
  }));

test("a review that failed after the model committed (a parse error, not the guard) reports its commit as followed by the failed phase", () =>
  withState(async (dir) => {
    const client = fakeClient();
    let state: SavedHistory;
    await assert.rejects(
      runTask(
        task,
        runner({
          review: () => {
            throw Object.assign(
              new Error("Agent output contained no <factory-result> block"),
              { modelWork: { head: "8".repeat(40) } },
            );
          },
        }),
        dir,
        { ...reportOptions(client), executionConfig: sandcastleConfig },
      ),
      /no <factory-result> block/,
    );
    state = JSON.parse(
      await readFile(join(dir, `${task.id}.json`), "utf8"),
    ) as SavedHistory;
    assert.equal(
      state.history.find((entry) => entry.phase === "review")!.modelWork.head,
      "8".repeat(40),
    );
    const body = client.comments.at(-1)!.body;
    assert.match(
      body,
      new RegExp(
        `- Reviewer commit: ${"8".repeat(40)} \\(the phase then failed\\)`,
      ),
    );
    assert.match(
      body,
      new RegExp(`- Task branch: factory/issue-44 at ${"8".repeat(40)}`),
    );
  }));

test("a checks-failed run reports the task branch at the head the model left", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state: ReportRun = await runTask(
      task,
      runner({
        checks: (c) =>
          c.baseline
            ? { result: "passed" }
            : { result: "failed", findings: ["check-01 boom"] },
        correction: (c) => ({
          result: "implemented",
          head: c.head === NEXT ? FIXED : "5".repeat(40),
        }),
      }),
      dir,
      { ...reportOptions(client), executionConfig: sandcastleConfig },
    );
    assert.equal(state.status, "checks-failed");
    const body = client.comments[0]!.body;
    assert.match(body, /Added the loader\./);
    assert.match(
      body,
      new RegExp(`- Task branch: factory/issue-44 at ${"5".repeat(40)}`),
    );
  }));

test("a failed run without model work names the task branch but no head", () => {
  const body = buildRunReport({
    taskId: "no-work-task",
    status: "failed",
    error: "sandbox died",
    startingCommit: HEAD,
    currentHead: HEAD,
    executionConfig: sandcastleConfig,
    history: [
      { phase: "implementation", status: "failed", error: "sandbox died" },
    ],
  });
  assert.match(body, /- Task branch: factory\/issue-44$/m);
  assert.doesNotMatch(body, /Task branch: factory\/issue-44 at/);
});

test("a fixture run has no task branch to report", () => {
  const body = buildRunReport({
    taskId: "fixture-task",
    status: "failed",
    error: "x",
    startingCommit: HEAD,
    executionConfig: { runner: "fixture", branch: null as string | null },
    history: [],
  } as RunReportState);
  assert.doesNotMatch(body, /Task branch/);
});

test("a run that recorded working sandbox hooks reports them as a verified fact, without a warning", () => {
  const body = buildRunReport({
    taskId: "t",
    status: "human-review",
    history: [],
    sandboxHooks: { outcome: "copied", directory: ".husky/_", files: 3 },
  });
  assert.match(
    body,
    /### Verified facts[\s\S]*- Git hooks: copied the generated \.husky\/_ \(3 files\)/,
  );
  assert.doesNotMatch(body, /UNAVAILABLE/);
});

test("a run with no hooks configured says so in the verified facts", () => {
  const body = buildRunReport({
    taskId: "t",
    status: "human-review",
    history: [],
    sandboxHooks: { outcome: "none" },
  });
  assert.match(body, /- Git hooks: no hooks configured in the source checkout/);
});

test("unavailable sandbox hooks are a visible paragraph, not only a verified-facts line", () => {
  const body = buildRunReport({
    taskId: "t",
    status: "human-review",
    history: [],
    sandboxHooks: {
      outcome: "unavailable",
      directory: ".husky/_",
      reason: "it does not exist in the source checkout",
    },
  });
  const [before] = body.split("### Verified facts");
  assert.match(before!, /Git hooks UNAVAILABLE in the sandbox: \.husky\/_/);
  assert.equal(body.match(/UNAVAILABLE/g)!.length, 1);
});

test("the Sandcastle ignore outcome is a verified fact, and an incomplete one is also a visible paragraph", () => {
  const created = buildRunReport({
    taskId: "t",
    status: "human-review",
    history: [],
    sandcastleIgnore: { outcome: "created" },
  });
  assert.match(
    created,
    /### Verified facts[\s\S]*- Sandcastle ignore: created \.sandcastle\/\.gitignore/,
  );
  const incomplete = buildRunReport({
    taskId: "t",
    status: "human-review",
    history: [],
    sandcastleIgnore: { outcome: "present-incomplete" },
  });
  const [before] = incomplete.split("### Verified facts");
  assert.match(before!, /Sandcastle ignore INCOMPLETE/);
  assert.equal(incomplete.match(/INCOMPLETE/g)!.length, 1);
});

test("the task worktree is a verified fact: fresh, or reused with the head it found and whether Sandcastle warned of a failed fetch", () => {
  const OLD = "6".repeat(40);
  const facts = (workspace: unknown) =>
    buildRunReport({
      taskId: "t",
      status: "human-review",
      history: [],
      workspace,
    } as RunReportState).split("### Verified facts")[1]!;
  assert.match(
    facts({
      kind: "fresh",
      foundHead: null,
      expectedHead: HEAD,
      fetchWarning: "not-seen",
    }),
    /- Task worktree: fresh\n/,
  );
  assert.match(
    facts({
      kind: "fresh",
      foundHead: null,
      expectedHead: HEAD,
      fetchWarning: "seen",
    }),
    /- Task worktree: fresh; Sandcastle reported a failed fetch\n/,
  );
  assert.match(
    facts({
      kind: "reused",
      foundHead: OLD,
      expectedHead: HEAD,
      fetchWarning: "not-seen",
    }),
    new RegExp(
      `- Task worktree: reused, found at ${OLD}, expected ${HEAD}; no failed-fetch warning from Sandcastle\\n`,
    ),
  );
  assert.match(
    facts({
      kind: "reused",
      foundHead: OLD,
      expectedHead: HEAD,
      fetchWarning: "seen",
    }),
    new RegExp(
      `- Task worktree: reused, found at ${OLD}, expected ${HEAD}; Sandcastle reported a failed fetch\\n`,
    ),
  );
  assert.doesNotMatch(
    buildRunReport({ taskId: "t", status: "human-review", history: [] }),
    /Task worktree/,
  );
});
