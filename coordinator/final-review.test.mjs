// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.mjs";
import { runTask } from "./engine.mjs";
import { createGitPublisher } from "./publication.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const task = {
  id: "issue-9",
  title: "Do it",
  request: "r",
  input: {},
};
const prText = {
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};
const reviewPrText = {
  prTitle: "feat: tighten behavior",
  prBody:
    "## Summary\nUpdated change\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};

async function environment(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-final-review-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "init", "-q", "-b", "main", work);
    git(work, "config", "user.email", "factory@example.invalid");
    git(work, "config", "user.name", "Factory Test");
    await writeFile(join(work, "f.txt"), "one\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "one");
    git(work, "remote", "add", "origin", remote);
    git(work, "checkout", "-q", "-b", "impl");
    await body({ remote, work, stateDirectory: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function commit(work, text) {
  await writeFile(join(work, "f.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  return git(work, "rev-parse", "HEAD");
}

function fakeTracker(events) {
  return {
    async findPullRequest() {
      return null;
    },
    async createDraftPullRequest() {
      events.push("create-draft");
      return { number: 7, url: "https://example.invalid/pull/7", draft: true };
    },
    async postReviewComment(args) {
      events.push(["comment", args]);
      return { id: 1 };
    },
    async updatePullRequest(args) {
      events.push(["edit", args]);
    },
    async markReady(args) {
      events.push(["ready", args]);
      return { ...args.pullRequest, draft: false };
    },
  };
}

function options(work, tracker, report) {
  return {
    coordinatorIdentity,
    startFromMain: { repositoryPath: work },
    publication: { git: createGitPublisher({ repositoryPath: work }), tracker },
    ...(report ? { report } : {}),
  };
}

test("reviewer commits are re-checked, pushed with an expected-SHA lease, commented, and marked ready", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    let reviewed;
    const checked = [];
    const events = [];
    const runner = {
      async run(phase, context) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") {
          checked.push(context.head);
          return { result: "passed" };
        }
        assert.equal(phase, "review");
        assert.equal(context.currentHead, implemented);
        assert.equal(
          git(remote, "rev-parse", "refs/heads/factory/issue-9"),
          implemented
        );
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          head: reviewed,
          ...reviewPrText,
          summary: "Added a missing case",
        };
      },
    };

    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events))
    );

    assert.deepEqual(checked, [implemented, reviewed]);
    assert.equal(state.status, "human-review");
    assert.equal(state.currentHead, reviewed);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      reviewed
    );
    assert.equal(state.publication.commit, reviewed);
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft", "edit", "comment", "ready"]
    );
    const comment = events[2][1];
    assert.match(comment.body, new RegExp(reviewed));
    assert.match(comment.body, /Added a missing case/);
    assert.equal(events[2][1].pullRequest.number, 7);
    const edit = events[1][1];
    assert.equal(state.prTitle, prText.prTitle);
    assert.equal("title" in edit, false);
    assert.ok(edit.body.startsWith(reviewPrText.prBody));
    assert.match(
      edit.body,
      new RegExp(
        `<!-- software-factory-run:issue-9 -->\\nStarting commit: ${state.startingCommit}\\nHead: ${reviewed}\\n$`,
        "u"
      )
    );
    assert.equal(state.review.readyAt !== undefined, true);
  }));

test("a review that changes nothing skips redundant checks and still marks ready", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const checked = [];
    const events = [];
    const runner = {
      async run(phase, context) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") {
          checked.push(context.head);
          return { result: "passed" };
        }
        return { result: "reviewed", head: context.currentHead };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events))
    );
    assert.deepEqual(checked, [implemented]);
    assert.equal(state.status, "human-review");
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft", "comment", "ready"]
    );
  }));

test("a reviewer commit without updated PR text ends blocked before publishing it", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    let reviewed;
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return { result: "reviewed", head: reviewed };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events))
    );

    assert.equal(state.status, "needs-human");
    assert.match(state.reason, /omitted prBody/u);
    assert.doesNotMatch(state.reason, /prTitle/u);
    assert.equal(state.reasonKind, "invalid-pr-text");
    assert.equal(state.currentHead, reviewed);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented
    );
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft"]
    );
  }));

test("a reviewer commit with partial PR text ends needs-human without publishing", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    let reviewed;
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return {
          result: "reviewed",
          head: reviewed,
          prBody: "## Summary\nUpdated\n## Evidence\nEvidence only",
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events))
    );
    assert.equal(state.status, "needs-human");
    assert.match(state.reason, /invalid PR body/u);
    assert.equal(state.reasonKind, "invalid-pr-text");
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented
    );
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["create-draft"]
    );
  }));

for (const [name, prTitle] of [
  ["blank", "   "],
  ["multi-line", "feat: a\nsecond line"],
  ["non-string", 42],
])
  test(`a valid reviewer body with a ${name} stray prTitle publishes the body only`, () =>
    environment(async ({ work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events = [];
      const runner = {
        async run(phase) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "checks") return { result: "passed" };
          const head = await commit(work, "three\n");
          return { result: "reviewed", head, ...reviewPrText, prTitle };
        },
      };
      const state = await runTask(
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events))
      );
      assert.equal(state.status, "human-review");
      assert.equal(state.prTitle, prText.prTitle);
      const edit = events.find((event) => event[0] === "edit")[1];
      assert.equal("title" in edit, false);
      assert.ok(edit.body.startsWith(reviewPrText.prBody));
    }));

test("a reviewer question survives malformed optional PR text", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        return {
          result: "question",
          questions: ["Which behavior should win?"],
          prTitle: reviewPrText.prTitle,
          prBody: "malformed",
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker([]))
    );
    assert.equal(state.status, "needs-human");
    assert.deepEqual(state.questions, ["Which behavior should win?"]);
  }));

test("missing PR edit capability is detected before pushing a reviewer commit", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const tracker = fakeTracker(events);
    delete tracker.updatePullRequest;
    let reviewed;
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return { result: "reviewed", head: reviewed, ...reviewPrText };
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, options(work, tracker)),
      /cannot update the reviewed pull request/u
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented
    );
    assert.deepEqual(events, ["create-draft"]);
  }));

test("a failed PR edit records the pushed commit and never marks ready", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const tracker = fakeTracker(events);
    tracker.updatePullRequest = async () => {
      events.push("edit-failed");
      throw new Error("GitHub rejected PR metadata");
    };
    let reviewed;
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return { result: "reviewed", head: reviewed, ...reviewPrText };
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, options(work, tracker)),
      /GitHub rejected PR metadata/u
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "issue-9.json"), "utf8")
    );
    assert.equal(saved.status, "failed");
    assert.equal(saved.publication.commit, reviewed);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      reviewed
    );
    assert.deepEqual(events, ["create-draft", "edit-failed"]);
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: failed final checks get a bounded correction, then another check run, then ready`, () =>
    environment(async ({ remote, work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      let reviewed;
      let corrected;
      const events = [];
      const phases = [];
      const runner = {
        async run(phase, context) {
          // The starting commit passes, so the final-check failure is attributed as introduced.
          if (context.baseline) return { result: "passed" };
          phases.push(phase);
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "review") {
            reviewed = await commit(work, "three\n");
            return { result: "reviewed", head: reviewed, ...reviewPrText };
          }
          if (phase === "correction") {
            assert.deepEqual(context.findings, ["[introduced] lint broke"]);
            corrected = await commit(work, "four\n");
            return { result: "implemented", head: corrected };
          }
          return context.head === reviewed
            ? { result: "failed", findings: ["lint broke"] }
            : { result: "passed" };
        },
      };
      const state = await selectedTask(
        provider,
        task,
        runner,
        stateDirectory,
        options(work, fakeTracker(events))
      );
      assert.deepEqual(phases, [
        "implementation",
        "checks",
        "review",
        "checks",
        "correction",
        "checks",
      ]);
      assert.equal(state.status, "human-review");
      assert.equal(state.correctionCycles, 1);
      assert.equal(
        git(remote, "rev-parse", "refs/heads/factory/issue-9"),
        corrected
      );
      assert.deepEqual(
        events.map((event) => (Array.isArray(event) ? event[0] : event)),
        ["create-draft", "edit", "comment", "ready"]
      );
    }));

// A runner whose implementation passes, whose reviewer commits, and whose final checks never pass.
function persistentFinalFailure(work, implemented) {
  let n = 0;
  return {
    async run(phase, context) {
      if (context.baseline) return { result: "passed" };
      if (phase === "implementation")
        return { result: "implemented", head: implemented, ...prText };
      if (phase === "review")
        return {
          result: "reviewed",
          head: await commit(work, "three\n"),
          ...reviewPrText,
          reviewedHead: context.currentHead,
        };
      if (phase === "correction")
        return {
          result: "implemented",
          head: await commit(work, `fix${++n}\n`),
        };
      return context.head === implemented
        ? { result: "passed" }
        : { result: "failed", findings: ["still broken"] };
    },
  };
}

const publishedReport = {
  repo: "owner/repo",
  issue: 9,
  reporter: {
    async publish() {
      return { status: "published", commentId: 42 };
    },
  },
};

const eventNames = (events) =>
  events.map((event) => (Array.isArray(event) ? event[0] : event));

test("persistent final-check failure is reported, leaves the PR draft, and does not update the remote", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      options(work, fakeTracker(events), publishedReport)
    );
    assert.equal(state.status, "checks-failed");
    assert.deepEqual(state.findings, ["still broken"]);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented
    );
    assert.deepEqual(eventNames(events), ["create-draft", "comment"]);
    const failureComment = events[1][1];
    assert.match(
      failureComment.marker,
      /software-factory-checks-failed:issue-9/
    );
    assert.match(
      failureComment.body,
      /final checks did not pass after review/i
    );
    assert.match(failureComment.body, /stays draft/);
    assert.match(
      failureComment.body,
      /https:\/\/github\.com\/owner\/repo\/issues\/9#issuecomment-42/
    );
    assert.equal(state.correctionCycles, 2);
  }));

test("a failed notice write leaves the outcome, the report and the remote unchanged and is recorded", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const tracker = {
      ...fakeTracker([]),
      async postReviewComment() {
        throw new Error("gh: HTTP 502");
      },
    };
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      options(work, tracker, publishedReport)
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.failedStage, "final-checks");
    assert.equal(state.report.status, "published");
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      implemented
    );
    assert.deepEqual(
      state.events
        .filter((event) => event.type === "final-checks-notice-failed")
        .map((event) => event.error),
      ["gh: HTTP 502"]
    );
  }));

test("without a published report URL the notice points at the report target", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      options(work, fakeTracker(events), {
        repo: "owner/repo",
        issue: 9,
        reporter: {
          async publish() {
            throw new Error("report write failed");
          },
        },
      })
    );
    assert.equal(state.report.status, "failed");
    const { body } = events[1][1];
    assert.match(body, /owner\/repo#9/);
    assert.doesNotMatch(body, /issuecomment/);
  }));

test("a reviewer commit under --no-writers that fails final checks ends checks-failed with no writer involved", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const state = await runTask(
      task,
      persistentFinalFailure(work, implemented),
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: work },
        report: { local: true },
        writerIdentity: { mode: "none" },
      }
    );
    assert.equal(state.status, "checks-failed");
    assert.equal(state.failedStage, "final-checks");
    assert.equal(state.report.status, "not-published");
    assert.equal(
      state.events.some((event) => event.type === "final-checks-notice-failed"),
      false
    );
  }));

test("a correction question during final checks ends needs-human with no failure notice", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const failing = persistentFinalFailure(work, implemented);
    const runner = {
      async run(phase, context) {
        if (phase === "correction")
          return { result: "question", questions: ["which one?"] };
        return failing.run(phase, context);
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events), publishedReport)
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.reasonKind, "question");
    assert.deepEqual(eventNames(events), ["create-draft"]);
  }));

test("a checks question on the reviewer's head ends needs-human with reason kind question", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const failing = persistentFinalFailure(work, implemented);
    const runner = {
      async run(phase, context) {
        if (phase === "checks" && context.head !== implemented)
          return { result: "question", questions: ["which checks?"] };
        return failing.run(phase, context);
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events), publishedReport)
    );
    assert.equal(state.status, "needs-human");
    assert.deepEqual(state.questions, ["which checks?"]);
    assert.equal(state.reasonKind, "question");
  }));

test("a remote head that moved since publication is not overwritten and the PR stays draft", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    let foreign;
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        const reviewed = await commit(work, "three\n");
        git(work, "checkout", "-q", "--detach", "main");
        foreign = await commit(work, "foreign\n");
        git(
          work,
          "push",
          "-q",
          "--force",
          "origin",
          `${foreign}:refs/heads/factory/issue-9`
        );
        git(work, "checkout", "-q", "impl");
        return { result: "reviewed", head: reviewed, ...reviewPrText };
      },
    };
    await assert.rejects(
      runTask(task, runner, stateDirectory, options(work, fakeTracker(events)))
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-9"),
      foreign
    );
    assert.deepEqual(events, ["create-draft"]);
  }));

test("a reviewer question ends at needs-human with the PR still draft", () =>
  environment(async ({ work, stateDirectory }) => {
    const implemented = await commit(work, "two\n");
    const events = [];
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        return { result: "question", questions: ["which one?"] };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, fakeTracker(events))
    );
    assert.equal(state.status, "needs-human");
    assert.equal(state.reasonKind, "question");
    assert.deepEqual(events, ["create-draft"]);
  }));

test("the hook gate runs before the draft push and again before the post-review push", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const start = git(work, "rev-parse", "main");
    const implemented = await commit(work, "two\n");
    let reviewed;
    const events = [];
    const gateCalls = [];
    const runner = {
      async run(phase) {
        if (phase === "implementation")
          return { result: "implemented", head: implemented, ...prText };
        if (phase === "checks") return { result: "passed" };
        reviewed = await commit(work, "three\n");
        return { result: "reviewed", head: reviewed, ...reviewPrText };
      },
    };
    const state = await runTask(task, runner, stateDirectory, {
      ...options(work, fakeTracker(events)),
      async hookGate(range) {
        events.push("gate");
        gateCalls.push(range);
        return { detected: false, evidence: [], hookChanges: [] };
      },
    });
    assert.deepEqual(gateCalls, [
      { base: start, head: implemented },
      { base: start, head: reviewed },
    ]);
    assert.equal(state.status, "human-review");
    assert.deepEqual(
      events.map((event) => (Array.isArray(event) ? event[0] : event)),
      ["gate", "create-draft", "gate", "edit", "comment", "ready"]
    );
    assert.equal(git(remote, "rev-parse", `factory/${task.id}`), reviewed);
  }));

for (const provider of ["codex", "claude"])
  test(`${provider}: a gate that correction cannot fix before the draft push publishes nothing and ends needs-human`, () =>
    environment(async ({ remote, work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events = [];
      const evidence = ["abc: commit-msg rejects this commit"];
      const phases = [];
      let n = 0;
      const runner = {
        async run(phase) {
          phases.push(phase);
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "correction")
            return {
              result: "implemented",
              head: await commit(work, `fix${++n}\n`),
            };
          return { result: "passed" };
        },
      };
      const state = await selectedTask(provider, task, runner, stateDirectory, {
        ...options(work, fakeTracker(events)),
        report: { local: true },
        async hookGate() {
          return { detected: true, evidence, hookChanges: [] };
        },
      });
      assert.equal(state.status, "needs-human");
      assert.deepEqual(state.hookBypass.evidence, evidence);
      assert.match(state.report.body, /commit-msg rejects this commit/);
      assert.deepEqual(events, []);
      assert.equal(phases.includes("review"), false);
      assert.equal(git(remote, "branch", "--list"), "");
    }));

for (const provider of ["codex", "claude"])
  test(`${provider}: a hook bypass in the reviewer's commit that correction cannot fix ends needs-human without the post-review push or ready`, () =>
    environment(async ({ remote, work, stateDirectory }) => {
      const implemented = await commit(work, "two\n");
      const events = [];
      const evidence = ["abc: commit-msg rejects this commit"];
      let n = 0;
      const runner = {
        async run(phase) {
          if (phase === "implementation")
            return { result: "implemented", head: implemented, ...prText };
          if (phase === "checks") return { result: "passed" };
          if (phase === "correction")
            return {
              result: "implemented",
              head: await commit(work, `fix${++n}\n`),
            };
          return {
            result: "reviewed",
            head: await commit(work, "three\n"),
            ...reviewPrText,
          };
        },
      };
      const state = await selectedTask(provider, task, runner, stateDirectory, {
        ...options(work, fakeTracker(events)),
        async hookGate({ head }) {
          return head === implemented
            ? { detected: false, evidence: [], hookChanges: [] }
            : { detected: true, evidence, hookChanges: [] };
        },
      });
      assert.equal(state.status, "needs-human");
      assert.equal(state.hookBypass.detected, true);
      assert.deepEqual(
        events.map((event) => (Array.isArray(event) ? event[0] : event)),
        ["create-draft"]
      );
      assert.equal(git(remote, "rev-parse", `factory/${task.id}`), implemented);
    }));
