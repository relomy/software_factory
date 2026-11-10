import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { createGitPublisher, createProductionPublication } from "./publication.mjs";

const coordinatorIdentity = { commit: "a".repeat(40), dirty: false, dirtyDigest: null };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function environment(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-publication-"));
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
    await body({ root, remote, work, stateDirectory: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function commitChange(work, text) {
  await writeFile(join(work, "f.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  return git(work, "rev-parse", "HEAD");
}

function fakeTracker(calls, existing = null) {
  return {
    async findPullRequest(args) { calls.push(["find", args]); return existing; },
    async createDraftPullRequest(args) {
      calls.push(["create", args]);
      return { number: 7, url: "https://example.invalid/pull/7", draft: true };
    },
    async postReviewComment() { return { id: 1 }; },
    async markReady({ pullRequest }) { return { ...pullRequest, draft: false }; },
  };
}

function runner(order, head) {
  return {
    async run(phase, context) {
      order.push(phase);
      if (phase === "implementation") return { result: "implemented", head };
      if (phase === "checks") return { result: "passed" };
      return { result: "reviewed", head: context.currentHead };
    },
  };
}

const task = { id: "issue-8", title: "Do it", request: "r", input: { specRevision: "2".repeat(40) } };

test("passing checks publish the branch from main and open one draft PR before review", () => environment(async ({ remote, work, stateDirectory }) => {
  const main = git(work, "rev-parse", "main");
  git(work, "checkout", "-q", "-b", "impl");
  const head = await commitChange(work, "two\n");
  const order = [];
  const trackerCalls = [];
  const publication = { git: createGitPublisher({ repositoryPath: work }), tracker: fakeTracker(trackerCalls) };
  const wrapped = runner(order, head);
  const original = publication.tracker.createDraftPullRequest;
  publication.tracker.createDraftPullRequest = async (args) => { order.push("create-pr"); return original(args); };

  const state = await runTask(task, wrapped, stateDirectory, {
    coordinatorIdentity,
    startFromMain: { repositoryPath: work },
    publication,
  });

  assert.deepEqual(order, ["implementation", "checks", "create-pr", "review"]);
  assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), head);
  assert.equal(state.startingCommit, main);
  assert.equal(state.publication.branch, "factory/issue-8");
  assert.equal(state.publication.commit, head);
  assert.equal(state.publication.pullRequest.number, 7);
  const create = trackerCalls.find(([kind]) => kind === "create")[1];
  assert.equal(create.base, "main");
  assert.match(create.body, /<!-- software-factory-run:issue-8 -->/);
  assert.equal((await JSON.parse(await readFile(join(stateDirectory, "issue-8.json"), "utf8"))).publication.commit, head);
}));

test("failed checks publish nothing", () => environment(async ({ remote, work, stateDirectory }) => {
  const head = await commitChange(work, "two\n");
  const trackerCalls = [];
  const failing = { async run(phase) {
    if (phase === "implementation") return { result: "implemented", head };
    return { result: "failed", findings: ["bad"] };
  } };
  const state = await runTask(task, failing, stateDirectory, {
    coordinatorIdentity,
    startFromMain: { repositoryPath: work },
    publication: { git: createGitPublisher({ repositoryPath: work }), tracker: fakeTracker(trackerCalls) },
  });
  assert.equal(state.status, "checks-failed");
  assert.deepEqual(trackerCalls, []);
  assert.equal(git(remote, "branch", "--list", "factory/*"), "");
}));

test("an existing PR for the run is reused, not duplicated", () => environment(async ({ work, stateDirectory }) => {
  const head = await commitChange(work, "two\n");
  const trackerCalls = [];
  const existing = { number: 3, url: "https://example.invalid/pull/3", draft: true };
  const state = await runTask(task, runner([], head), stateDirectory, {
    coordinatorIdentity,
    startFromMain: { repositoryPath: work },
    publication: { git: createGitPublisher({ repositoryPath: work }), tracker: fakeTracker(trackerCalls, existing) },
  });
  assert.equal(state.publication.pullRequest.number, 3);
  assert.equal(trackerCalls.some(([kind]) => kind === "create"), false);
}));

test("initial publication force-replaces a stale remote branch; later updates use an expected-SHA lease", () => environment(async ({ remote, work }) => {
  const publisher = createGitPublisher({ repositoryPath: work });
  const main = git(work, "rev-parse", "main");
  git(work, "checkout", "-q", "-b", "stale");
  const stale = await commitChange(work, "stale\n");
  git(work, "push", "-q", "origin", "stale:refs/heads/factory/x");
  git(work, "checkout", "-q", "main");
  git(work, "checkout", "-q", "-b", "fresh", main);
  const fresh = await commitChange(work, "fresh\n");

  await publisher.publishBranch({ branch: "factory/x", commit: fresh, startingCommit: main });
  assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), fresh);
  assert.notEqual(fresh, stale);

  const next = await commitChange(work, "next\n");
  await assert.rejects(publisher.publishBranch({ branch: "factory/x", commit: next, startingCommit: main, expectedRemoteSha: stale }));
  assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), fresh);
  await publisher.publishBranch({ branch: "factory/x", commit: next, startingCommit: main, expectedRemoteSha: fresh });
  assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), next);
}));

test("publication refuses a commit that does not descend from the recorded main commit", () => environment(async ({ remote, work }) => {
  const main = git(work, "rev-parse", "main");
  git(work, "checkout", "-q", "--orphan", "other");
  await commitChange(work, "orphan\n");
  const orphan = git(work, "rev-parse", "HEAD");
  await assert.rejects(
    createGitPublisher({ repositoryPath: work }).publishBranch({ branch: "factory/y", commit: orphan, startingCommit: main }),
    /does not descend/,
  );
  assert.equal(git(remote, "branch", "--list", "factory/*"), "");
}));

test("production publication fails closed without an explicit credential", () => {
  const tracker = fakeTracker([]);
  for (const credential of [undefined, null, "", "  ", {}, { token: "" }]) {
    assert.throws(() => createProductionPublication({ credential, repositoryPath: ".", tracker }), /explicit scoped writer credential/);
  }
  assert.ok(createProductionPublication({ credential: { token: "t" }, repositoryPath: ".", tracker }).git);
});
