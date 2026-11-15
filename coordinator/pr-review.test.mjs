import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { createGhTracker } from "./gh.mjs";
import { buildPhasePrompt } from "./prompts.mjs";
import { resolveReviewComparison } from "./review-comparison.mjs";
import {
  createGitPublisher,
  resolveFactoryPullRequest,
  runMarker,
} from "./publication.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const task = {
  id: "review-pr-7",
  title: "Review it",
  request: "r",
  input: {},
};

async function commit(work, file, content, message) {
  await writeFile(join(work, file), content);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

// A checkout whose work tree sits on the PR branch, like the task worktree. The PR branches from `target`, which
// then moves on (unless `empty`), so the PR's changes are not the same as "everything since the target tip".
async function environment(body, { target = "main", empty = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "factory-pr-review-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "init", "-q", "-b", "main", work);
    git(work, "config", "user.email", "factory@example.invalid");
    git(work, "config", "user.name", "Factory Test");
    git(work, "remote", "add", "origin", remote);
    const main = await commit(work, "f.txt", "one\n", "one");
    git(work, "push", "-q", "origin", "main:refs/heads/main");
    if (target !== "main") {
      git(work, "checkout", "-q", "-b", target);
      await commit(work, "target.txt", "target\n", "target only");
      git(work, "push", "-q", "origin", `${target}:refs/heads/${target}`);
    }
    const branchPoint = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "-b", "factory/original");
    if (!empty) {
      await commit(work, "f.txt", "two\n", "two");
      await commit(work, "g.txt", "pr\n", "pr second commit");
    }
    const prHead = git(work, "rev-parse", "HEAD");
    git(
      work,
      "push",
      "-q",
      "origin",
      "factory/original:refs/heads/factory/original"
    );
    if (!empty) {
      git(work, "checkout", "-q", target);
      await commit(work, "later.txt", "later\n", "base moved");
      git(work, "push", "-q", "origin", `${target}:refs/heads/${target}`);
      git(work, "checkout", "-q", "factory/original");
    }
    await body({
      remote,
      work,
      main,
      branchPoint,
      prHead,
      target,
      comparisonFor: (head = prHead) =>
        resolveReviewComparison({
          repositoryPath: work,
          head,
          baseBranch: target,
        }),
      stateDirectory: join(root, "state"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const pullRequest = (head, comparison) => ({
  number: 7,
  url: "https://example.invalid/pull/7",
  draft: true,
  title: "feat: original title",
  body: `Original body\n\n${runMarker("original-run")}\nCloses #39\nStarting commit: ${head}\nHead: ${head}\n`,
  branch: "factory/original",
  head,
  baseBranch: comparison.targetBranch,
  comparison,
});
const prText = {
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};

function fakeTracker(events, comments = []) {
  return {
    async findPullRequest() {
      throw new Error("must not search for a pull request");
    },
    async createDraftPullRequest() {
      throw new Error("must not create a pull request");
    },
    async postReviewComment(args) {
      events.push("comment");
      comments.push(args.body);
      return { id: 1, args };
    },
    async updatePullRequest(args) {
      events.push(["edit", args]);
    },
    async markReady(args) {
      events.push("ready");
      return { ...args.pullRequest, draft: false };
    },
  };
}

for (const provider of ["codex", "claude"])
  test(`${provider}: a PR-head run starts from the pull request's current head and goes through the review sequence`, () =>
    environment(
      async ({ remote, work, prHead, comparisonFor, stateDirectory }) => {
        const phases = [];
        let reviewed;
        const events = [];
        const runner = {
          async run(phase, context) {
            phases.push(phase);
            if (phase === "checks") return { result: "passed" };
            assert.equal(phase, "review");
            assert.equal(context.currentHead, prHead);
            assert.equal(context.startingCommit, prHead);
            assert.equal(
              context.pullRequest.body,
              pullRequest(prHead, comparisonFor()).body
            );
            await writeFile(join(work, "f.txt"), "three\n");
            git(work, "commit", "-q", "-am", "three");
            reviewed = git(work, "rev-parse", "HEAD");
            return {
              result: "reviewed",
              head: reviewed,
              summary: "Tightened",
              ...prText,
            };
          },
        };
        const state = await selectedTask(
          provider,
          task,
          runner,
          stateDirectory,
          {
            coordinatorIdentity,
            reviewPullRequest: pullRequest(prHead, comparisonFor()),
            publication: {
              git: createGitPublisher({ repositoryPath: work }),
              tracker: fakeTracker(events),
            },
          }
        );
        assert.deepEqual(phases, ["checks", "review", "checks"]);
        assert.equal(state.status, "human-review");
        assert.equal(state.startingCommit, prHead);
        assert.equal(state.pullRequestReview.number, 7);
        assert.equal(
          git(remote, "rev-parse", "refs/heads/factory/original"),
          reviewed
        );
        assert.deepEqual(
          events.map((event) => (Array.isArray(event) ? event[0] : event)),
          ["edit", "comment", "ready"]
        );
        assert.equal(events[0][1].title, prText.prTitle);
        assert.ok(events[0][1].body.startsWith(prText.prBody));
        assert.match(
          events[0][1].body,
          new RegExp(
            `${runMarker("original-run")}\\nCloses #39\\nStarting commit: ${prHead}\\nHead: ${reviewed}\\n$`,
            "u"
          )
        );
        assert.equal(state.publication.pullRequest.number, 7);
      }
    ));

for (const provider of ["codex", "claude"])
  test(`${provider}: a final-check failure on an already-ready pull request is announced without claiming draft and leaves it ready`, () =>
    environment(async ({ work, prHead, comparisonFor, stateDirectory }) => {
      const events = [];
      const commitText = (text) => commit(work, "f.txt", text, text.trim());
      const tracker = {
        ...fakeTracker(events),
        async postReviewComment(args) {
          events.push(["comment", args]);
          return { id: 1 };
        },
      };
      let fixes = 0;
      const runner = {
        async run(phase, context) {
          if (phase === "checks")
            return context.head === prHead
              ? { result: "passed" }
              : { result: "failed", findings: ["broken"] };
          if (phase === "correction")
            return {
              result: "implemented",
              head: await commitText(`fix${++fixes}\n`),
            };
          return {
            result: "reviewed",
            head: await commitText("three\n"),
            ...prText,
            reviewedHead: context.currentHead,
          };
        },
      };
      const state = await selectedTask(provider, task, runner, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: {
          ...pullRequest(prHead, comparisonFor()),
          draft: false,
        },
        publication: {
          git: createGitPublisher({ repositoryPath: work }),
          tracker,
        },
      });
      assert.equal(state.status, "checks-failed");
      assert.equal(state.publication.pullRequest.draft, false);
      assert.deepEqual(
        events.map((event) => event[0] ?? event),
        ["comment"]
      );
      const { body } = events[0][1];
      assert.match(body, /did not pass after review/);
      assert.doesNotMatch(body, /draft/i);
    }));

test("a PR-head run requires writers and cannot combine with other start modes", () =>
  environment(async ({ prHead, comparisonFor, stateDirectory }) => {
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(prHead, comparisonFor()),
      }),
      /publication/
    );
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(prHead, comparisonFor()),
        startFromMain: { repositoryPath: "." },
        publication: {},
      }),
      /cannot be combined/
    );
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: {
          ...pullRequest(prHead, comparisonFor()),
          comparison: undefined,
        },
        publication: {},
      }),
      /review comparison/
    );
  }));

// The real prompt the reviewer is given, built from the context the engine hands the runner, and the commands
// that prompt tells the reviewer to run, executed in the task worktree.
function runPromptCommands(built, work) {
  const { baseCommit } = built.arguments;
  assert.ok(
    built.template.includes("git diff {{baseCommit}}...HEAD") &&
      built.template.includes("git log {{baseCommit}}..HEAD --oneline"),
    "the review prompt no longer tells the reviewer how to read the range"
  );
  return {
    baseCommit,
    diff: git(work, "diff", `${baseCommit}...HEAD`),
    log: git(work, "log", `${baseCommit}..HEAD`, "--oneline"),
  };
}

async function reviewThroughPrompt(
  { work, prHead, comparisonFor, stateDirectory },
  { comments = [] } = {}
) {
  const seen = {};
  const runner = {
    async run(phase, context) {
      if (phase === "checks") return { result: "passed" };
      seen.context = context;
      seen.built = await buildPhasePrompt("review", task, context, []);
      Object.assign(seen, runPromptCommands(seen.built, work));
      return { result: "reviewed", summary: "Looked at it" };
    },
  };
  const state = await runTask(task, runner, stateDirectory, {
    coordinatorIdentity,
    reviewPullRequest: pullRequest(prHead, comparisonFor()),
    publication: {
      git: createGitPublisher({ repositoryPath: work }),
      tracker: fakeTracker([], comments),
    },
  });
  return { ...seen, state };
}

test("the reviewer's prompt gets the PR's own diff and log while the run still starts at the PR head", () =>
  environment(async (env) => {
    const comments = [];
    const result = await reviewThroughPrompt(env, { comments });
    // Execution identity: the PR head, unchanged, for the starting commit and the publication guards.
    assert.equal(result.context.startingCommit, env.prHead);
    assert.equal(result.context.currentHead, env.prHead);
    assert.equal(result.state.startingCommit, env.prHead);
    assert.equal(result.state.publication.startingCommit, env.prHead);
    assert.equal(result.state.publication.commit, env.prHead);
    // Review comparison base: the branch point, not the head.
    assert.notEqual(result.baseCommit, env.prHead);
    assert.equal(result.baseCommit, env.branchPoint);
    assert.equal(result.built.arguments.currentCommit, env.prHead);
    // Real commits in the range: both PR commits, the changed lines, nothing from the base's later commit.
    assert.deepEqual(
      result.log.split("\n").map((line) => line.slice(8)),
      ["pr second commit", "two"]
    );
    assert.match(result.diff, /^\+two$/m);
    assert.match(result.diff, /^\+pr$/m);
    assert.doesNotMatch(result.diff, /later/);
    // The run records the evidence.
    const recorded = result.state.pullRequestReview;
    assert.equal(recorded.targetBranch, "main");
    assert.equal(recorded.targetTip, git(env.work, "rev-parse", "origin/main"));
    assert.equal(recorded.mergeBase, env.branchPoint);
    assert.equal(recorded.head, env.prHead);
    assert.equal(recorded.diffEmpty, false);
    const started = result.state.events.find(
      ({ type }) => type === "pull-request-review-started"
    );
    assert.equal(started.mergeBase, env.branchPoint);
    assert.equal(started.targetBranch, "main");
    assert.equal(started.head, env.prHead);
    // A real review keeps the normal comment.
    assert.match(comments[0], /Final review of run `review-pr-7` completed/);
    assert.doesNotMatch(comments[0], /Nothing to review/);
  }));

test("a custom target branch drives the reviewer's diff, not main", () =>
  environment(
    async (env) => {
      const result = await reviewThroughPrompt(env);
      assert.equal(result.baseCommit, env.branchPoint);
      assert.notEqual(result.baseCommit, env.main);
      assert.equal(result.state.pullRequestReview.targetBranch, "release/1");
      assert.match(result.diff, /^\+two$/m);
      // A diff against main would also show the release-only file.
      assert.doesNotMatch(result.diff, /target/);
      assert.deepEqual(
        result.log.split("\n").map((line) => line.slice(8)),
        ["pr second commit", "two"]
      );
    },
    { target: "release/1" }
  ));

test("a legitimately empty PR diff is reported as nothing to review, not as a substantive review", () =>
  environment(
    async (env) => {
      const comments = [];
      const result = await reviewThroughPrompt(env, { comments });
      assert.equal(result.baseCommit, env.prHead);
      assert.equal(result.diff, "");
      assert.equal(result.log, "");
      assert.equal(result.state.pullRequestReview.diffEmpty, true);
      assert.equal(result.state.status, "human-review");
      assert.match(comments[0], /Nothing to review in this PR/);
      assert.match(comments[0], new RegExp(env.prHead));
      assert.doesNotMatch(comments[0], /Final review of run/);
      assert.doesNotMatch(comments[0], /completed/);
    },
    { empty: true }
  ));

function fakeGh(pr) {
  return async (args) => {
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify(pr);
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

test("only an open factory pull request can be reviewed, resolved at its current head", async () => {
  const head = "9".repeat(40);
  const factoryPr = {
    number: 7,
    url: "u",
    isDraft: true,
    state: "OPEN",
    headRefName: "factory/x",
    headRefOid: head,
    baseRefName: "release/1",
    title: "feat: review me",
    body: `${runMarker("x")}\nbody`,
  };
  const resolve = (pr) =>
    resolveFactoryPullRequest({
      tracker: createGhTracker({ repo: "o/r", gh: fakeGh(pr) }),
      number: 7,
    });
  assert.deepEqual(await resolve(factoryPr), {
    number: 7,
    url: "u",
    draft: true,
    branch: "factory/x",
    head,
    baseBranch: "release/1",
    title: "feat: review me",
    body: `${runMarker("x")}\nbody`,
  });
  await assert.rejects(resolve({ ...factoryPr, state: "MERGED" }), /merged/i);
  await assert.rejects(resolve({ ...factoryPr, state: "CLOSED" }), /closed/i);
  await assert.rejects(
    resolve({ ...factoryPr, body: "human PR" }),
    /not a factory pull request/i
  );
  await assert.rejects(
    resolve({ ...factoryPr, headRefName: "feature/y" }),
    /not a factory pull request/i
  );
});

test("--review-pr requires a repo and a report target or --no-writers", () => {
  const cli = new URL("./cli.mjs", import.meta.url).pathname;
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [cli, "run", "--task", "/nonexistent.json", ...args],
      { encoding: "utf8" }
    );
  assert.match(run("--review-pr", "7").stderr, /--review-pr requires --repo/);
  assert.match(
    run("--review-pr", "7", "--repo", ".", "--no-writers").stderr,
    /--review-pr cannot be combined with --no-writers/
  );
  assert.match(
    run(
      "--review-pr",
      "7",
      "--repo",
      ".",
      "--implement-from-main",
      "--issue",
      "1"
    ).stderr,
    /cannot be combined/
  );
});

async function selectedTask(provider, task, runner, directory, options) {
  const modelSelection = { provider, model: "explicit-alias" };
  return runTask(
    task,
    {
      ...runner,
      async run(phase, context) {
        if (phase !== "checks")
          assert.deepEqual(context.modelSelection, modelSelection);
        return runner.run(phase, context);
      },
    },
    directory,
    {
      ...options,
      executionConfig: {
        runner: "sandcastle",
        model: "explicit-alias",
        modelSelection,
      },
    }
  );
}
