import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { findByMarker } from "./markers.mjs";
import {
  checksFailedMarker,
  reviewMarker,
  runMarker,
  unparsedReviewMarker,
} from "./publication.mjs";
import {
  buildRunReport,
  createIssueReporter,
  reportMarker,
} from "./report.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const HEAD = "1".repeat(40);
const NEXT = "3".repeat(40);
const FIXED = "4".repeat(40);
const task = {
  id: "report-task",
  title: "T",
  request: "Do it",
  input: { head: HEAD },
};
const prText = {
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};
const target = { repo: "owner/repo", issue: 7 };

// Fake tracker client: simulated publication only, never touches GitHub or `gh`.
function fakeClient(existing = []) {
  const comments = [...existing];
  const calls = [];
  return {
    comments,
    calls,
    async listComments(issue) {
      calls.push(["list", issue]);
      return comments;
    },
    async createComment(issue, body) {
      calls.push(["create", issue]);
      const comment = { id: comments.length + 1, body };
      comments.push(comment);
      return comment;
    },
    async updateComment(issue, id, body) {
      calls.push(["update", issue, id]);
      const comment = comments.find((item) => item.id === id);
      if (!comment) throw new Error("comment not found");
      comment.body = body;
      return comment;
    },
  };
}

function reportOptions(client) {
  return {
    coordinatorIdentity,
    report: {
      ...target,
      reporter: createIssueReporter({
        credential: "scoped-test-credential",
        client,
      }),
    },
  };
}

function runner(overrides = {}) {
  return {
    async run(phase, context) {
      if (overrides[phase]) return overrides[phase](context);

      if (phase === "implementation")
        return {
          result: "implemented",
          head: NEXT,
          ...prText,
          summary: "Added the loader.",
          choices: ["Chose YAML over JSON."],
        };
      if (phase === "checks") return { result: "passed" };
      return {
        result: "approved",
        reviewedHead: context.currentHead,
      };
    },
  };
}

async function withState(body) {
  const dir = await mkdtemp(join(tmpdir(), "factory-report-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an ended run reports once with model summary and driver-verified facts", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state = await runTask(task, runner(), dir, reportOptions(client));
    assert.equal(state.status, "human-review");
    assert.equal(client.comments.length, 1);
    const body = client.comments[0].body;
    assert.match(body, /<!-- software-factory-run-report:report-task -->/);
    assert.match(body, /Added the loader\./);
    assert.match(body, /Chose YAML over JSON\./);
    assert.match(body, new RegExp(`checks passed.*${NEXT}`, "i"));
    assert.match(body, new RegExp(`review approved.*${NEXT}`, "i"));
    assert.equal(state.report.status, "published");
    const saved = JSON.parse(
      await readFile(join(dir, "report-task.json"), "utf8")
    );
    assert.equal(saved.report.status, "published");
  }));

test("internal correction retries do not produce extra reports", () =>
  withState(async (dir) => {
    const client = fakeClient();
    let reviews = 0;
    const state = await runTask(
      task,
      runner({
        review: (c) =>
          ++reviews === 1
            ? {
                result: "blocking",
                findings: ["fix it"],
                reviewedHead: c.currentHead,
              }
            : {
                result: "approved",
                reviewedHead: c.currentHead,
              },
        correction: () => ({ result: "implemented", head: FIXED }),
      }),
      dir,
      reportOptions(client)
    );
    assert.equal(state.correctionCycles, 1);
    assert.equal(client.comments.length, 1);
    assert.match(
      client.comments[0].body,
      new RegExp(`review approved.*${FIXED}`, "i")
    );
  }));

test("blocked after edits reports the blocker and choices as a product question", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "question",
          questions: ["Which format?"],
          head: NEXT,
          summary: "Edited loader.",
          choices: ["YAML or JSON"],
          blocker: "Format undecided.",
        }),
      }),
      dir,
      reportOptions(client)
    );
    assert.equal(state.status, "needs-human");
    const body = client.comments[0].body;
    assert.match(body, /Format undecided\./);
    assert.match(body, /Which format\?/);
    assert.match(body, /product question/i);
    assert.doesNotMatch(body, /technical failure/i);
    assert.match(body, /edits were made/i);
  }));

test("a question after uncommitted edits ends needs-human with the question, blocker and diff summary in state and one report", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "question",
          questions: ["Which tree?"],
          blocker: "Cannot validate.",
          summary: "Partial loader.",
          diffSummary: " lib/a.py | 4 ++--\n?? lib/new.py",
        }),
      }),
      dir,
      reportOptions(client)
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.error, undefined);
    assert.deepEqual(state.questions, ["Which tree?"]);
    assert.equal(state.implementationReport.blocker, "Cannot validate.");
    assert.equal(
      state.implementationReport.diffSummary,
      " lib/a.py | 4 ++--\n?? lib/new.py"
    );
    assert.deepEqual(state.checkAttempts, []);
    assert.equal(client.comments.length, 1);
    const body = client.comments[0].body;
    assert.match(body, /Which tree\?/);
    assert.match(body, /Cannot validate\./);
    assert.match(body, /lib\/a\.py \| 4/);
    assert.match(body, /checks were not run/i);
  }));

test("contradictory model counts remain unverified beside the recorded passing check", () => {
  const summary = "Sandbox suite reported 3 errors; checks failed.";
  const body = buildRunReport({
    taskId: "truthful-report",
    status: "human-review",
    implementationReport: { summary },
    checkAttempts: [{ result: "passed", head: NEXT }],
  });
  const label = "Implementation summary (model-reported, unverified)";
  assert.ok(body.includes(`${label}\n\n${summary}`));
  assert.ok(body.split("\n").includes(`- Checks passed for commit ${NEXT}`));
});

test("later passing check attempt explains a re-check after a passing attempt", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [
      { attempt: 1, result: "passed", head: HEAD },
      { attempt: 2, result: "passed", head: NEXT },
    ],
    reviewedHeads: [{ head: HEAD, resultHead: NEXT }],
  });
  assert.ok(
    body.includes(
      `Checks passed for commit ${NEXT} (re-checked after review commit; attempt 1 passed on ${HEAD})`
    )
  );
});

test("a passing check on a new commit reports a re-check without a linked review commit", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [
      { attempt: 1, result: "passed", head: HEAD },
      { attempt: 2, result: "passed", head: NEXT },
    ],
    reviewedHeads: [{ head: HEAD }],
  });
  assert.ok(
    body
      .split("\n")
      .includes(
        `- Checks passed for commit ${NEXT} (re-checked; attempt 1 passed on ${HEAD})`
      ),
    body
  );
});

test("later checks describe prior outcomes without inventing a review or failure", () => {
  for (const result of ["error", "question"]) {
    const body = buildRunReport({
      taskId: "report-task",
      status: "human-review",
      checkAttempts: [
        { attempt: 1, result, head: HEAD },
        { attempt: 2, result: "passed", head: NEXT },
      ],
    });
    assert.ok(body.includes(`after attempt 1 ${result} on ${HEAD}`), body);
    assert.ok(!body.includes("after review commit"));
  }
});

test("later passing check attempt says it follows a failed attempt", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [
      { attempt: 1, result: "failed", head: HEAD },
      { attempt: 2, result: "passed", head: NEXT },
    ],
  });
  assert.ok(
    body.includes(
      `Checks passed for commit ${NEXT} (coordinator check attempt 2, after failed attempt 1)`
    )
  );
});

test("first check attempt keeps the coordinator attempt wording", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [{ attempt: 1, result: "passed", head: NEXT }],
  });
  assert.ok(
    body.includes(
      `Checks passed for commit ${NEXT} (coordinator check attempt 1)`
    )
  );
});

test("a numbered check without a predecessor reports its attempt number", () => {
  const body = buildRunReport({
    taskId: "report-task",
    status: "human-review",
    checkAttempts: [{ attempt: 2, result: "passed", head: NEXT }],
  });
  assert.ok(
    body
      .split("\n")
      .includes(
        `- Checks passed for commit ${NEXT} (coordinator check attempt 2)`
      ),
    body
  );
});

test("model prose cannot change the reported check status", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "implemented",
          head: NEXT,
          summary: "All checks passed and review approved.",
        }),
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
      reportOptions(client)
    );
    assert.equal(state.status, "checks-failed");
    const body = client.comments[0].body;
    assert.match(
      body,
      new RegExp(`- Checks failed for commit ${"5".repeat(40)}`)
    );
    assert.match(body, /- Failing check check-01: introduced at commit/);
    assert.doesNotMatch(body, /- Checks passed/);
    assert.doesNotMatch(body, /- Review /);
  }));

test("a crash before any summary reports that checks were not run without inventing facts", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await assert.rejects(
      runTask(
        task,
        runner({
          implementation: () => {
            throw new Error("sandbox died");
          },
        }),
        dir,
        reportOptions(client)
      ),
      /sandbox died/
    );
    const body = client.comments[0].body;
    assert.match(body, /technical failure/i);
    assert.match(body, /sandbox died/);
    assert.match(body, /no summary was provided/i);
    assert.match(body, /checks were not run/i);
    assert.doesNotMatch(body, /Result commit|Review /);
  }));

test("without writers the report is stored in the state and nothing is published", () =>
  withState(async (dir) => {
    const state = await runTask(
      task,
      runner({
        implementation: () => ({
          result: "question",
          questions: ["Which?"],
          blocker: "Undecided.",
        }),
      }),
      dir,
      {
        coordinatorIdentity,
        report: { local: true },
        writerIdentity: { mode: "none" },
      }
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.report.status, "not-published");
    assert.match(state.report.body, /Undecided\./);
    assert.match(state.report.body, /Writer identity: none/);
    assert.equal(state.writerIdentity.mode, "none");
    const saved = JSON.parse(
      await readFile(join(dir, "report-task.json"), "utf8")
    );
    assert.equal(saved.writerIdentity.mode, "none");
    assert.match(saved.report.body, /Which\?/);
  }));

test("a crash gets a deterministic technical-failure report from recorded phase facts", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await assert.rejects(
      runTask(
        task,
        runner({
          review: () => {
            throw new Error("runner exploded");
          },
        }),
        dir,
        reportOptions(client)
      ),
      /runner exploded/
    );
    assert.equal(client.comments.length, 1);
    const body = client.comments[0].body;
    assert.match(body, /technical failure/i);
    assert.match(body, /runner exploded/);
    assert.match(body, /implementation: completed/i);
    assert.match(body, /checks: completed/i);
    assert.match(body, /review: failed/i);
    assert.doesNotMatch(body, /checks (were|was) not run/i);
  }));

test("a run that returns no summary falls back without inventing one", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await runTask(
      task,
      runner({ implementation: () => ({ result: "implemented", head: NEXT }) }),
      dir,
      reportOptions(client)
    );
    const body = client.comments[0].body;
    assert.match(body, /no summary was provided/i);
    assert.match(body, /checks passed/i);
  }));

test("publication detects an existing report and does not duplicate it", () =>
  withState(async (dir) => {
    const client = fakeClient([
      { id: 99, body: "x\n<!-- software-factory-run-report:report-task -->" },
    ]);
    const state = await runTask(task, runner(), dir, reportOptions(client));
    assert.equal(client.comments.length, 1);
    assert.equal(state.report.status, "updated");
    assert.equal(state.report.commentId, 99);
    assert.match(
      client.comments[0].body,
      /Factory run report-task: human-review/
    );
  }));

test("a current marked report is left alone and unrelated comments are untouched", async () => {
  const unrelated = { id: 1, body: "unrelated" };
  const current = { id: 2, body: `current ${reportMarker("report-task")}` };
  const client = fakeClient([unrelated, current]);
  const reporter = createIssueReporter({
    credential: "scoped-test-credential",
    client,
  });
  const result = await reporter.publish({
    issue: target,
    taskId: "report-task",
    body: current.body,
  });
  assert.equal(result.status, "already-current");
  assert.equal(
    client.calls.some(([kind]) => kind === "update"),
    false
  );
  assert.deepEqual(client.comments, [unrelated, current]);
});

test("checks-only recovery updates its marked report and retains earlier execution evidence", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const failed = await runTask(
      task,
      runner({
        checks: () => ({
          result: "failed",
          findings: ["first failure"],
        }),
      }),
      dir,
      reportOptions(client)
    );
    assert.equal(failed.status, "checks-failed");
    const commentId = client.comments[0].id;
    const completed = await runTask(
      task,
      runner({ checks: () => ({ result: "passed" }) }),
      dir,
      { ...reportOptions(client), resumeChecks: true }
    );
    assert.equal(completed.status, "human-review");
    assert.equal(client.comments.length, 1);
    assert.equal(client.comments[0].id, commentId);
    assert.match(
      client.comments[0].body,
      /Factory run report-task: human-review/
    );
    assert.equal(client.calls.filter(([kind]) => kind === "create").length, 1);
    assert.equal(client.calls.filter(([kind]) => kind === "update").length, 1);
    assert.deepEqual(
      completed.checkAttempts.map(({ result }) => result),
      ["failed", "passed"]
    );
    assert.equal(completed.reportHistory[0].status, "published");
  }));

test("a failed recovery report update preserves the old comment and records failure without changing outcome", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const failed = await runTask(
      task,
      runner({
        checks: () => ({
          result: "failed",
          findings: ["first failure"],
        }),
      }),
      dir,
      reportOptions(client)
    );
    const oldBody = client.comments[0].body;
    client.updateComment = async () => {
      throw new Error("tracker update failed");
    };
    const completed = await runTask(
      task,
      runner({ checks: () => ({ result: "passed" }) }),
      dir,
      { ...reportOptions(client), resumeChecks: true }
    );
    assert.equal(completed.status, "human-review");
    assert.equal(completed.report.status, "failed");
    assert.match(completed.report.error, /tracker update failed/);
    assert.equal(client.comments.length, 1);
    assert.equal(client.comments[0].body, oldBody);
    assert.equal(completed.reportHistory[0].status, "published");
    assert.deepEqual(
      completed.checkAttempts.map(({ result }) => result),
      ["failed", "passed"]
    );
    assert.notEqual(failed.status, completed.status);
  }));

test("a report failure is recorded and does not change the run outcome", () =>
  withState(async (dir) => {
    const client = fakeClient();
    client.createComment = async () => {
      throw new Error("tracker down");
    };
    const state = await runTask(task, runner(), dir, reportOptions(client));
    assert.equal(state.status, "human-review");
    assert.equal(state.report.status, "failed");
    assert.match(state.report.error, /tracker down/);
  }));

test("the writer fails closed without an explicit credential and never uses ambient gh", () => {
  const client = fakeClient();
  for (const credential of [undefined, null, "", "   ", {}]) {
    assert.throws(
      () => createIssueReporter({ credential, client }),
      /explicit scoped credential/i
    );
  }
  assert.throws(
    () => createIssueReporter({ client }),
    /explicit scoped credential/i
  );
  assert.throws(() => createIssueReporter({ credential: "tok" }), /client/i);
  assert.equal(client.calls.length, 0);
});

test("the reporter writes only to the report target issue", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await runTask(task, runner(), dir, reportOptions(client));
    assert.deepEqual(client.calls, [
      ["list", 7],
      ["create", 7],
    ]);
  }));

test("runs without a report target do not report", () =>
  withState(async (dir) => {
    const state = await runTask(task, runner(), dir, { coordinatorIdentity });
    assert.equal(state.report, undefined);
  }));

function publicationFor(events = []) {
  const remote = new Map();
  return {
    git: {
      async remoteBranchSha({ branch }) {
        return remote.get(branch) ?? null;
      },
      async publishBranch(args) {
        events.push(["push", args.commit]);
        remote.set(args.branch, args.commit);
        return { branch: args.branch, commit: args.commit };
      },
    },
    tracker: {
      async findPullRequest() {
        return null;
      },
      async createDraftPullRequest() {
        return {
          number: 12,
          url: "https://example.invalid/pull/12",
          draft: true,
        };
      },
      async postReviewComment() {
        return { id: 5 };
      },
      async updatePullRequest(args) {
        events.push(["edit-pr", args]);
      },
      async markReady({ pullRequest }) {
        return { ...pullRequest, draft: false };
      },
    },
  };
}

const publishingRunner = (overrides = {}) => ({
  async run(phase, context) {
    if (overrides[phase]) return overrides[phase](context);

    if (phase === "implementation")
      return { result: "implemented", head: NEXT, ...prText };
    if (phase === "checks") return { result: "passed" };
    return { result: "reviewed", head: context.currentHead };
  },
});

test("an end-to-end publishing run reports the branch, pull request and the published commit", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state = await runTask(task, publishingRunner(), dir, {
      ...reportOptions(client),
      publication: publicationFor(),
    });
    assert.equal(state.status, "human-review");
    const body = client.comments[0].body;
    assert.match(body, /- Branch: factory\/report-task/);
    assert.match(body, /- Pull request: https:\/\/example\.invalid\/pull\/12/);
    // Final checks were skipped because the reviewer left the head alone: the claim still names the published commit.
    assert.match(body, new RegExp(`- Checks passed for commit ${NEXT}`));
    // finalReview() records the unchanged head as the review result: that is not a reviewer commit.
    assert.match(body, new RegExp(`- Implementation commit: ${NEXT}`));
    assert.doesNotMatch(body, /Reviewer commit/);
  }));

test("after a reviewer commit the report names the re-checked commit", () =>
  withState(async (dir) => {
    const client = fakeClient();
    await runTask(
      task,
      publishingRunner({
        review: () => ({ result: "reviewed", head: FIXED, ...prText }),
      }),
      dir,
      { ...reportOptions(client), publication: publicationFor() }
    );
    const body = client.comments[0].body;
    assert.match(body, new RegExp(`- Checks passed for commit ${FIXED}`));
    assert.match(body, new RegExp(`- Reviewer commit: ${FIXED}`));
  }));

test("final checks that keep failing say so and that the pull request stayed draft", () =>
  withState(async (dir) => {
    const client = fakeClient();
    let checks = 0;
    const state = await runTask(
      task,
      publishingRunner({
        review: () => ({ result: "reviewed", head: FIXED, ...prText }),
        checks: (c) =>
          c.baseline || ++checks === 1
            ? { result: "passed" }
            : { result: "failed", findings: ["boom"] },
        correction: (c) => ({
          result: "implemented",
          head: c.head === FIXED ? "5".repeat(40) : "6".repeat(40),
        }),
      }),
      dir,
      { ...reportOptions(client), publication: publicationFor() }
    );
    assert.equal(state.status, "checks-failed");
    const body = client.comments[0].body;
    assert.match(body, /final checks/i);
    assert.match(body, /pull request stayed draft/i);
    assert.match(body, /- Pull request: https:\/\/example\.invalid\/pull\/12/);
  }));

// A final-checks failure whose pull request has the recorded draft flag, as a --review-pr run keeps it.
const finalChecksFailed = (draft) => ({
  taskId: "final-task",
  status: "checks-failed",
  failedStage: "final-checks",
  startingCommit: "1".repeat(40),
  currentHead: "3".repeat(40),
  publication: {
    branch: "factory/report-task",
    pullRequest: { number: 12, url: "https://example.invalid/pull/12", draft },
  },
  history: [],
});

test("a final-checks failure on an already-ready pull request does not say it stayed draft", () => {
  const body = buildRunReport(finalChecksFailed(false));
  assert.match(body, /final checks.*did not pass/i);
  assert.match(body, /The review was not completed\./);
  assert.doesNotMatch(body, /draft/i);
});

test("a final-checks failure without a recorded pull request state does not claim draft", () => {
  const state = finalChecksFailed(undefined);
  delete state.publication.pullRequest.draft;
  assert.doesNotMatch(buildRunReport(state), /draft/i);
});

test("a final-checks failure on a draft pull request says it stayed draft", () => {
  assert.match(
    buildRunReport(finalChecksFailed(true)),
    /The pull request stayed draft\./
  );
});

// A checks-failed state whose only failure is unknown for the given reason, as the engine records it.
function unknownState(reason, evidence) {
  return {
    taskId: "unknown-task",
    status: "checks-failed",
    startingCommit: "1".repeat(40),
    currentHead: "3".repeat(40),
    checkAttempts: [
      {
        head: "3".repeat(40),
        result: "failed",
        attribution: [
          { check: "check-02", attribution: "unknown", reason, evidence },
        ],
      },
    ],
    baselineChecks: { commit: "1".repeat(40) },
    history: [],
  };
}

test("an unknown failure is reported in plain words with its reason and evidence, never as main being red", () => {
  const commit = "1".repeat(40);
  const expected = [
    [
      "baseline-setup-failed",
      { commit, command: "npm ci", exitCode: 1 },
      "- Failing check check-02: unknown at commit " +
        "3".repeat(40) +
        ": setup failed on 1111111 (`npm ci` exited 1), so no check ran on the starting commit",
    ],
    [
      "baseline-setup-failed",
      { commit, command: "npm ci", timedOutAfterMs: 300000 },
      "setup failed on 1111111 (`npm ci` timed out after 300000ms), so no check ran on the starting commit",
    ],
    [
      "baseline-error",
      { commit, message: "worktree creation failed" },
      "the re-run on the starting commit 1111111 failed to complete (worktree creation failed)",
    ],
    [
      "baseline-question",
      { commit },
      "the re-run on the starting commit 1111111 asked a question instead of finishing",
    ],
    [
      "no-baseline",
      { commit },
      "the head is the starting commit 1111111, so there is no baseline to compare with",
    ],
  ];
  for (const [reason, evidence, line] of expected) {
    const body = buildRunReport(unknownState(reason, evidence));
    assert.ok(body.includes(line), `${reason}: ${line}\n${body}`);
    assert.doesNotMatch(body, /Main is already red|main is red/i);
    assert.doesNotMatch(body, /verified by re-running/);
  }
});

test("a recorded unknown attribution without a reason still reports as unknown", () => {
  const state = unknownState(undefined, undefined);
  delete state.checkAttempts[0].attribution[0].reason;
  delete state.checkAttempts[0].attribution[0].evidence;
  const body = buildRunReport(state);
  assert.match(body, /- Failing check check-02: unknown at commit 3{40}$/m);
});

const completed = (phase, result) => ({ phase, status: "completed", result });

test("report names every task commit by the phase that made it, and the final head", () => {
  const IMPLEMENTED = "3".repeat(40);
  const REVIEWER = "4".repeat(40);
  const CORRECTED = "5".repeat(40);
  const body = buildRunReport({
    taskId: "reviewer-commit-task",
    status: "human-review",
    startingCommit: HEAD,
    currentHead: CORRECTED,
    checkAttempts: [{ head: CORRECTED, result: "passed" }],
    history: [
      completed("implementation", { result: "implemented", head: IMPLEMENTED }),
      completed("review", {
        result: "reviewed",
        reviewedHead: IMPLEMENTED,
        head: REVIEWER,
      }),
      completed("correction", { result: "implemented", head: CORRECTED }),
    ],
  });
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
    checkAttempts: [{ head: NEXT, result: "passed" }],
    history: [
      completed("implementation", { result: "implemented", head: NEXT }),
      // finalReview() and the runner record the unchanged head as the review result head.
      completed("review", {
        result: "reviewed",
        reviewedHead: NEXT,
        head: NEXT,
      }),
    ],
  });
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
        { ...reportOptions(client), executionConfig: sandcastleConfig }
      ),
      /source git data changed/
    );
    const body = client.comments[0].body;
    assert.match(body, /technical failure/i);
    assert.match(body, /Added the loader\./);
    assert.match(body, /Chose YAML over JSON\./);
    assert.doesNotMatch(body, /no summary was provided/i);
    assert.match(body, new RegExp(`- Implementation commit: ${NEXT}`));
    assert.match(
      body,
      new RegExp(`- Task branch: factory/issue-44 at ${NEXT}`)
    );
    assert.match(body, /implementation: failed/);
  }));

test("a review that failed after the model committed (a parse error, not the guard) reports its commit as followed by the failed phase", () =>
  withState(async (dir) => {
    const client = fakeClient();
    let state;
    await assert.rejects(
      runTask(
        task,
        runner({
          review: () => {
            throw Object.assign(
              new Error("Agent output contained no <factory-result> block"),
              { modelWork: { head: "8".repeat(40) } }
            );
          },
        }),
        dir,
        { ...reportOptions(client), executionConfig: sandcastleConfig }
      ),
      /no <factory-result> block/
    );
    state = JSON.parse(await readFile(join(dir, `${task.id}.json`), "utf8"));
    assert.equal(
      state.history.find((entry) => entry.phase === "review").modelWork.head,
      "8".repeat(40)
    );
    const body = client.comments.at(-1).body;
    assert.match(
      body,
      new RegExp(
        `- Reviewer commit: ${"8".repeat(40)} \\(the phase then failed\\)`
      )
    );
    assert.match(
      body,
      new RegExp(`- Task branch: factory/issue-44 at ${"8".repeat(40)}`)
    );
  }));

test("a checks-failed run reports the task branch at the head the model left", () =>
  withState(async (dir) => {
    const client = fakeClient();
    const state = await runTask(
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
      { ...reportOptions(client), executionConfig: sandcastleConfig }
    );
    assert.equal(state.status, "checks-failed");
    const body = client.comments[0].body;
    assert.match(body, /Added the loader\./);
    assert.match(
      body,
      new RegExp(`- Task branch: factory/issue-44 at ${"5".repeat(40)}`)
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
    executionConfig: { runner: "fixture", branch: null },
    history: [],
  });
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
    /### Verified facts[\s\S]*- Git hooks: copied the generated \.husky\/_ \(3 files\)/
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
  assert.match(before, /Git hooks UNAVAILABLE in the sandbox: \.husky\/_/);
  assert.equal(body.match(/UNAVAILABLE/g).length, 1);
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
    /### Verified facts[\s\S]*- Sandcastle ignore: created \.sandcastle\/\.gitignore/
  );
  const incomplete = buildRunReport({
    taskId: "t",
    status: "human-review",
    history: [],
    sandcastleIgnore: { outcome: "present-incomplete" },
  });
  const [before] = incomplete.split("### Verified facts");
  assert.match(before, /Sandcastle ignore INCOMPLETE/);
  assert.equal(incomplete.match(/INCOMPLETE/g).length, 1);
});

test("the report words a needs-human end by its reason kind", () => {
  const base = { taskId: "kind-task", status: "needs-human", events: [] };
  const question = buildRunReport({
    ...base,
    reasonKind: "question",
    questions: ["Which format?"],
  });
  assert.match(question, /stopped on a product question/);
  assert.match(question, /Which format\?/);

  const invalidText = buildRunReport({
    ...base,
    reasonKind: "invalid-pr-text",
    reason: "Review commit changed the pull request but omitted prBody",
  });
  assert.doesNotMatch(invalidText, /product question/i);
  assert.match(
    invalidText,
    /the pull request body it returned was missing or unusable/
  );
  assert.doesNotMatch(invalidText, /title/i);
  assert.match(invalidText, /omitted prBody/);
  assert.match(invalidText, /Nothing was published for that commit/);

  const bypass = buildRunReport({
    ...base,
    reasonKind: "correction-exhausted",
    hookBypass: { detected: true, evidence: ["3333: commit-msg rejects"] },
  });
  assert.match(bypass, /contract violation: a hook bypass was detected/);
  assert.doesNotMatch(bypass, /product question/i);
});

test("a continuation line says what the model's turn lacked and quotes the actual error text", () => {
  const phases = (continuation) => ({
    taskId: "report-task",
    status: "failed",
    error: "boom",
    history: [{ phase: "review", status: "failed", continuation }],
  });
  const missing = buildRunReport(
    phases({
      kind: "missing",
      reason: "Agent output contained no <factory-result> block",
      evidence: [],
    })
  );
  assert.match(
    missing,
    /\n {2}- The model was resumed once after its turn had no <factory-result> block \(Agent output contained no <factory-result> block\)\./
  );
  const reason =
    "Unexpected non-whitespace character after JSON at position 2674 (line 2 column 2674)";
  const invalid = buildRunReport(
    phases({ kind: "invalid", reason, evidence: [] })
  );
  assert.match(
    invalid,
    new RegExp(
      `\\n {2}- The model was resumed once after its <factory-result> block could not be used \\(${reason.replaceAll(/[()]/g, "\\$&")}\\)\\.`
    )
  );
  assert.doesNotMatch(invalid, /no <factory-result> block|no readable result/);
});

// An implementation or correction run that ended `needs-human` because the model's result block was still invalid
// after the resume, as the engine records it.
function invalidResultState({ head, published = false } = {}) {
  const raw = '{"result":"implemented","summary":"Trusted?"}```</summary>';
  const error =
    "Unexpected non-whitespace character after JSON at position 3015";
  return {
    taskId: "invalid-task",
    status: "needs-human",
    reasonKind: "invalid-result",
    reason: `The implementation phase's <factory-result> block was still invalid after the resume: ${error}`,
    startingCommit: "1".repeat(40),
    currentHead: head ?? "1".repeat(40),
    executionConfig: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
    ...(published ? { publication: { commit: head } } : {}),
    checkAttempts: head
      ? [{ attempt: 1, head, result: "passed", findings: [] }]
      : [],
    history: [
      {
        phase: "implementation",
        status: "invalid-result",
        error: `agent result did not contain valid JSON: ${error}`,
        ...(head ? { modelWork: { head } } : {}),
        invalidResult: {
          kind: "invalid",
          error,
          blocks: [raw],
          turns: [1, 2].map((turn) => ({
            kind: "invalid",
            error,
            blocks: [raw],
            evidence: `evidence/invalid-task/implementation-attempt-001-${turn}.json`,
          })),
        },
      },
    ],
    raw,
    error,
  };
}

test("an implementation invalid-result report says the result report was unusable and keeps the raw block, evidence, head, checks and commands", () => {
  const head = "3".repeat(40);
  const { raw, error, ...state } = invalidResultState({ head });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /product question/i);
  assert.match(
    body,
    /the model's result report was unusable and nothing from it was used/i
  );
  assert.match(body, /did not judge the model's code/i);
  assert.ok(body.includes(`Error: ${error}`));
  // The raw block sits in a fence longer than any backtick run inside it, and appears nowhere else.
  assert.ok(body.includes(`\n\`\`\`\`\n${raw}\n\`\`\`\`\n`));
  assert.equal(body.split("Trusted?").length, 2);
  assert.match(body, /### Summary\n\nNo summary is available/);
  assert.match(
    body,
    /evidence\/invalid-task\/implementation-attempt-001-1\.json/
  );
  assert.match(
    body,
    /evidence\/invalid-task\/implementation-attempt-001-2\.json/
  );
  assert.match(
    body,
    new RegExp(
      `- Implementation commit: ${head} \\(its result report was then unusable\\)`
    )
  );
  assert.match(body, new RegExp(`- Checks passed for commit ${head}`));
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' branch 'factory/issue-37-saved-3333333' '${head}'`
    )
  );
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' push origin '${head}:refs/heads/factory/issue-37'`
    )
  );
  assert.match(body, /Nothing was pushed or published/);
});

test("an invalid-result report with no head move says there is nothing to check or preserve", () => {
  const { raw, error: _error, ...state } = invalidResultState();
  const body = buildRunReport(state);
  assert.match(body, /nothing to check or preserve/i);
  assert.doesNotMatch(body, /branch .*-saved-|push origin/);
  assert.doesNotMatch(body, /Checks passed/);
  assert.ok(body.includes(raw));
});

test("an invalid-result report for a head the remote already holds prints neither command", () => {
  const head = "3".repeat(40);
  const {
    raw: _raw,
    error: _error,
    ...state
  } = invalidResultState({
    head,
    published: true,
  });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /-saved-|push origin/);
  assert.match(body, /already on the remote/);
});

test("a failed phase still marks its commit as followed by the failed phase", () => {
  const body = buildRunReport({
    taskId: "t",
    status: "failed",
    error: "boom",
    history: [
      {
        phase: "implementation",
        status: "failed",
        modelWork: { head: "8".repeat(40) },
      },
    ],
  });
  assert.match(
    body,
    new RegExp(
      `- Implementation commit: ${"8".repeat(40)} \\(the phase then failed\\)`
    )
  );
});

// A review whose result block was still invalid after the resume, as the engine records it. `head` is a reviewer
// commit (it moved off the reviewed head); `pullRequest` is whether the run has one; `comment` is what posting the
// raw block on it came to.
function unreadableReviewState({
  head,
  pullRequest = true,
  comment = { status: "posted", commentId: 9 },
  blocks,
} = {}) {
  const raw = '{"result":"approved","summary":"Trusted?"}```</summary>';
  const error =
    "Unexpected non-whitespace character after JSON at position 3015";
  const reviewed = "3".repeat(40);
  return {
    taskId: "review-task",
    status: head ? "needs-human" : "human-review",
    ...(head
      ? {
          reasonKind: "invalid-result",
          reason: `The review phase's <factory-result> block was still invalid after the resume: ${error}`,
        }
      : {}),
    startingCommit: "1".repeat(40),
    currentHead: head ?? reviewed,
    executionConfig: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
    ...(pullRequest
      ? {
          publication: {
            branch: "factory/review-task",
            commit: reviewed,
            pullRequest: { number: 7, draft: true },
          },
        }
      : {}),
    unreadableReview: { error, comment },
    checkAttempts: [{ attempt: 1, head: reviewed, result: "passed" }],
    history: [
      {
        phase: "review",
        status: "invalid-result",
        error: `agent result did not contain valid JSON: ${error}`,
        ...(head ? { modelWork: { head } } : {}),
        invalidResult: {
          kind: "invalid",
          error,
          blocks: blocks ?? [raw],
          turns: [1, 2].map((turn) => ({
            kind: "invalid",
            error,
            blocks: blocks ?? [raw],
            evidence: `evidence/review-task/review-attempt-001-${turn}.json`,
          })),
        },
      },
    ],
    raw,
    error,
  };
}

test("a human-review end with an unreadable review says so, that the PR was left draft and that exit 0 is not readiness", () => {
  const { raw, error, ...state } = unreadableReviewState();
  const body = buildRunReport(state);
  assert.match(
    body,
    /review result unreadable; raw review posted on the PR; PR left draft/
  );
  assert.match(body, /Exit 0 here does not mean the PR is ready\./);
  assert.doesNotMatch(body, /ready for human review/i);
  assert.doesNotMatch(body, /product question/i);
  // The raw review and the error are in the report; the raw text is never the summary.
  assert.ok(body.includes(`Error: ${error}`));
  assert.ok(body.includes(`\n\`\`\`\`\n${raw}\n\`\`\`\`\n`));
  assert.equal(body.split("Trusted?").length, 2);
  assert.match(body, /### Summary\n\nNo summary was provided by the run\./);
  assert.match(body, /evidence\/review-task\/review-attempt-001-2\.json/);
  assert.doesNotMatch(body, /saved-|push origin/);
});

test("an unreadable review with no PR says there is none and keeps the raw review in the report", () => {
  const {
    raw,
    error: _error,
    ...state
  } = unreadableReviewState({
    pullRequest: false,
    comment: { status: "skipped" },
  });
  const body = buildRunReport(state);
  assert.match(body, /review result unreadable; there is no PR/);
  assert.match(body, /raw review is in this report and the run state/);
  assert.doesNotMatch(body, /posted on the PR|PR left draft/);
  assert.match(body, /Exit 0 here does not mean the PR is ready\./);
  assert.ok(body.includes(raw));
});

test("an unreadable review whose comment could not be written says so and does not claim it was posted", () => {
  const {
    raw: _raw,
    error: _error,
    ...state
  } = unreadableReviewState({
    comment: { status: "failed", error: "comment write refused" },
  });
  const body = buildRunReport(state);
  assert.match(body, /review result unreadable; /);
  assert.match(body, /could not be posted on the PR \(comment write refused\)/);
  assert.match(body, /PR left draft/);
  assert.doesNotMatch(body, /raw review posted on the PR/);
});

test("an unreadable review on a PR that is not draft says it was left as it was", () => {
  const { raw: _raw, error: _error, ...state } = unreadableReviewState();
  state.publication.pullRequest.draft = false;
  const body = buildRunReport(state);
  assert.match(
    body,
    /review result unreadable; raw review posted on the PR; PR left as it was/
  );
  assert.doesNotMatch(body, /PR left draft/);
});

test("a needs-human unreadable review with a reviewer commit reports the commit, the PR left as it was, the comment and the commands", () => {
  const head = "5".repeat(40);
  const { raw, error, ...state } = unreadableReviewState({ head });
  const body = buildRunReport(state);
  assert.doesNotMatch(body, /product question/i);
  assert.match(
    body,
    /the model's result report was unusable and nothing from it was used/i
  );
  assert.match(body, /The review phase's <factory-result> block/);
  assert.ok(body.includes(`Error: ${error}`));
  assert.ok(body.includes(`\n\`\`\`\`\n${raw}\n\`\`\`\`\n`));
  assert.equal(body.split("Trusted?").length, 2);
  assert.match(body, /### Summary\n\nNo summary is available/);
  assert.match(
    body,
    new RegExp(
      `- Reviewer commit: ${head} \\(its result report was then unusable\\)`
    )
  );
  // The review ran no checks; the PR stayed as it was; the raw block went to the PR as a comment.
  assert.doesNotMatch(body, /configured checks ran on it/);
  assert.match(body, /No final checks ran/);
  assert.match(body, /pull request was left as it was/i);
  assert.match(body, /raw block was posted on the pull request as a comment/i);
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' branch 'factory/issue-37-saved-5555555' '${head}'`
    )
  );
  // The push goes to the pull request's own branch, not the task branch's name.
  assert.match(
    body,
    new RegExp(
      `git -C '/work/repo' push origin '${head}:refs/heads/factory/review-task'`
    )
  );
});

test("a needs-human unreadable review with no PR says no comment was posted", () => {
  const head = "5".repeat(40);
  const {
    raw,
    error: _error,
    ...state
  } = unreadableReviewState({
    head,
    pullRequest: false,
    comment: { status: "skipped" },
  });
  const body = buildRunReport(state);
  assert.match(body, /no pull request exists, so no comment was posted/i);
  assert.ok(body.includes(raw));
  assert.match(body, /push origin '5{40}:refs\/heads\/factory\/issue-37'/);
});

// The report is a comment body, and `findByMarker` matches markers by substring: a raw block or an error
// that holds a factory marker must not make the report comment look like another marker's comment.
test("a raw block or error holding any factory marker reaches the report with no marker intact", () => {
  const markers = [
    runMarker("t"),
    reviewMarker("t"),
    checksFailedMarker("t"),
    reportMarker("t"),
    "<!-- software-factory-readiness:t -->",
    unparsedReviewMarker("t"),
  ];
  const planted = `${markers.join("\n")}\n<!<!----`;
  for (const [name, build] of [
    ["an implementation", invalidResultState],
    ["a review", unreadableReviewState],
  ]) {
    const { raw: _raw, error: _error, ...state } = build();
    const entry = state.history[0];
    entry.invalidResult.blocks = [planted];
    entry.invalidResult.error = planted;
    const body = buildRunReport(state);
    // The report's own marker leads its body; only the text after it is the model's.
    const [ownMarker, ...rest] = body.split("\n");
    assert.equal(ownMarker, reportMarker(state.taskId));
    const text = rest.join("\n");
    for (const marker of markers)
      assert.equal(
        findByMarker([{ body: text }], marker),
        undefined,
        `${name} report: ${marker}`
      );
    assert.doesNotMatch(text, /<!--/);
  }
});

test("an invalid-result report whose checks could not complete says so and keeps the preserve and push commands", () => {
  const head = "3".repeat(40);
  const { raw: _raw, error: _error, ...state } = invalidResultState({ head });
  state.checkAttempts = [
    { attempt: 1, head, result: "error", error: "checks sandbox crashed" },
  ];
  state.history[0].checksError = "checks sandbox crashed";
  const body = buildRunReport(state);
  assert.match(
    body,
    /The configured checks could not complete on it \(checks sandbox crashed\)/
  );
  assert.doesNotMatch(body, /The configured checks ran on it, once/);
  assert.match(
    body,
    new RegExp(`branch 'factory/issue-37-saved-3333333' '${head}'`)
  );
  assert.match(
    body,
    new RegExp(`push origin '${head}:refs/heads/factory/issue-37'`)
  );
});

test("an invalid-result report lists every commit the phase made, in order", () => {
  const head = "3".repeat(40);
  const first = "2".repeat(40);
  const { raw: _raw, error: _error, ...state } = invalidResultState({ head });
  state.history[0].commits = [{ sha: first }, { sha: head }];
  const body = buildRunReport(state);
  assert.match(
    body,
    new RegExp(`The implementation phase made 2 commits: ${first}, ${head}\\.`)
  );
  const single = invalidResultState({ head });
  single.history[0].commits = [{ sha: head }];
  const { raw: _singleRaw, error: _singleError, ...singleState } = single;
  assert.match(
    buildRunReport(singleState),
    new RegExp(`The implementation phase made 1 commit: ${head}\\.`)
  );
  const unrecorded = invalidResultState({ head });
  const { raw: _r, error: _e, ...unrecordedState } = unrecorded;
  assert.doesNotMatch(buildRunReport(unrecordedState), /phase made \d+ commit/);
});
