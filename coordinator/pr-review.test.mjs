import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { createGhTracker } from "./gh.mjs";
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
  input: { specRevision: "2".repeat(40) },
};

async function environment(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-pr-review-"));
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
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "factory/original");
    await writeFile(join(work, "f.txt"), "two\n");
    git(work, "commit", "-q", "-am", "two");
    const prHead = git(work, "rev-parse", "HEAD");
    git(
      work,
      "push",
      "-q",
      "origin",
      "factory/original:refs/heads/factory/original"
    );
    await body({
      remote,
      work,
      main,
      prHead,
      stateDirectory: join(root, "state"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function commitText(work, text) {
  await writeFile(join(work, "f.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  return git(work, "rev-parse", "HEAD");
}

const pullRequest = (head) => ({
  number: 7,
  url: "https://example.invalid/pull/7",
  draft: true,
  branch: "factory/original",
  head,
});

function fakeTracker(events) {
  return {
    async findPullRequest() {
      throw new Error("must not search for a pull request");
    },
    async createDraftPullRequest() {
      throw new Error("must not create a pull request");
    },
    async postReviewComment(args) {
      events.push("comment");
      return { id: 1, args };
    },
    async markReady(args) {
      events.push("ready");
      return { ...args.pullRequest, draft: false };
    },
  };
}

test("a PR-head run starts from the pull request's current head and goes through the review sequence", () =>
  environment(async ({ remote, work, prHead, stateDirectory }) => {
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
        await writeFile(join(work, "f.txt"), "three\n");
        git(work, "commit", "-q", "-am", "three");
        reviewed = git(work, "rev-parse", "HEAD");
        return { result: "reviewed", head: reviewed, summary: "Tightened" };
      },
    };
    const state = await runTask(task, runner, stateDirectory, {
      coordinatorIdentity,
      reviewPullRequest: pullRequest(prHead),
      publication: {
        git: createGitPublisher({ repositoryPath: work }),
        tracker: fakeTracker(events),
      },
    });
    assert.deepEqual(phases, ["checks", "review", "checks"]);
    assert.equal(state.status, "human-review");
    assert.equal(state.startingCommit, prHead);
    assert.equal(state.pullRequestReview.number, 7);
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/original"),
      reviewed
    );
    assert.deepEqual(events, ["comment", "ready"]);
    assert.equal(state.publication.pullRequest.number, 7);
  }));

test("a final-check failure on an already-ready pull request is announced without claiming draft and leaves it ready", () =>
  environment(async ({ work, prHead, stateDirectory }) => {
    const events = [];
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
            head: await commitText(work, `fix${++fixes}\n`),
          };
        await writeFile(join(work, "f.txt"), "three\n");
        git(work, "commit", "-q", "-am", "three");
        return {
          result: "reviewed",
          head: git(work, "rev-parse", "HEAD"),
          reviewedHead: context.currentHead,
          specRevision: task.input.specRevision,
        };
      },
    };
    const state = await runTask(task, runner, stateDirectory, {
      coordinatorIdentity,
      reviewPullRequest: { ...pullRequest(prHead), draft: false },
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
  environment(async ({ prHead, stateDirectory }) => {
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(prHead),
      }),
      /publication/
    );
    await assert.rejects(
      runTask(task, { async run() {} }, stateDirectory, {
        coordinatorIdentity,
        reviewPullRequest: pullRequest(prHead),
        startFromMain: { repositoryPath: "." },
        publication: {},
      }),
      /cannot be combined/
    );
  }));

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
