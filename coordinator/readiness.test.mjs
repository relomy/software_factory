import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readinessTaskId, reconcileReadinessPublication } from "./readiness.mjs";

test("readiness task identity is reusable for issues other than 247", () => {
  assert.equal(readinessTaskId("relomy/dk_results", 312), "github-relomy-dk_results-issue-312-readiness");
  assert.equal(readinessTaskId("owner/project", 4), "github-owner-project-issue-4-readiness");
});

test("publication retry reconciles its marker and preserves unrelated labels", async () => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-publication-"));
  const state = completedQuestionState("task-other-issue");
  const comments = [];
  const labels = new Set(["needs-info", "bug"]);
  let creates = 0;
  const github = {
    async listComments() { return comments; },
    async createComment(_repo, _number, body) {
      creates += 1;
      const created = { id: creates, body, url: `https://example.test/comment/${creates}`, created_at: "2026-11-09T00:00:00Z" };
      comments.push(created);
      return created;
    },
    async ensureLabel() { return false; },
    async getIssue() { return { labels: [...labels].map((name) => ({ name })) }; },
    async addLabel(_repo, _number, name) { labels.add(name); },
    async removeLabel(_repo, _number, name) { labels.delete(name); },
  };
  try {
    const args = { stateDirectory: directory, taskId: state.taskId, repository: "owner/project", issueNumber: 312, issue: {}, state, github };
    const first = await reconcileReadinessPublication(args);
    const second = await reconcileReadinessPublication(args);
    assert.equal(creates, 1);
    assert.equal(first.comment.url, "https://example.test/comment/1");
    assert.equal(second.comment.url, first.comment.url);
    assert.deepEqual(new Set(second.labels.final), new Set(["needs-info", "bug", "needs-human"]));
    assert.equal(second.labels.removedRequestLabel, false);
    const saved = JSON.parse(await readFile(join(directory, "publication-task-other-issue-readiness-1.json"), "utf8"));
    assert.equal(saved.status, "published");
    assert.equal(saved.labels.addedResultLabel, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("publication retry after comment succeeds but label operation fails does not duplicate the comment", async () => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-partial-publication-"));
  const state = completedQuestionState("task-partial");
  const comments = [];
  const labels = new Set(["needs-info"]);
  let creates = 0;
  let failLabel = true;
  const github = {
    async listComments() { return comments; },
    async createComment(_repo, _number, body) {
      creates += 1;
      const created = { id: creates, body, url: `https://example.test/comment/${creates}`, created_at: "2026-11-09T00:00:00Z" };
      comments.push(created);
      return created;
    },
    async ensureLabel() { return false; },
    async getIssue() { return { labels: [...labels].map((name) => ({ name })) }; },
    async addLabel(_repo, _number, name) {
      if (failLabel) throw new Error("simulated label API failure");
      labels.add(name);
    },
    async removeLabel(_repo, _number, name) { labels.delete(name); },
  };
  try {
    const args = { stateDirectory: directory, taskId: state.taskId, repository: "owner/project", issueNumber: 9, issue: {}, state, github };
    await assert.rejects(reconcileReadinessPublication(args), /simulated label API failure/);
    failLabel = false;
    const recovered = await reconcileReadinessPublication(args);
    assert.equal(creates, 1);
    assert.equal(recovered.comment.url, "https://example.test/comment/1");
    assert.deepEqual(new Set(recovered.labels.final), new Set(["needs-info", "needs-human"]));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent publishers share the task lease and do not duplicate comments or readiness work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-concurrent-publication-"));
  const state = completedQuestionState("task-concurrent");
  const pinnedState = structuredClone(state);
  const comments = [];
  const labels = new Set(["agent:review", "needs-info"]);
  const enteredListComments = deferred();
  const finishListComments = deferred();
  let creates = 0;
  const readinessModelCalls = 1;
  const github = {
    async ensureLabel() { return false; },
    async listComments() {
      enteredListComments.resolve();
      await finishListComments.promise;
      return comments;
    },
    async createComment(_repo, _number, body) {
      creates += 1;
      const created = { id: creates, body, url: `https://example.test/comment/${creates}`, created_at: "2026-11-09T00:00:00Z" };
      comments.push(created);
      return created;
    },
    async getIssue() { return { labels: [...labels].map((name) => ({ name })) }; },
    async addLabel(_repo, _number, name) { labels.add(name); },
    async removeLabel(_repo, _number, name) { labels.delete(name); },
  };
  try {
    const args = { stateDirectory: directory, taskId: state.taskId, repository: "owner/project", issueNumber: 9, issue: {}, state, github };
    const first = reconcileReadinessPublication(args);
    await enteredListComments.promise;
    await assert.rejects(reconcileReadinessPublication(args), /Another task holds the single-active-task lease/);
    finishListComments.resolve();
    const publication = await first;
    assert.equal(creates, 1);
    assert.equal(comments.length, 1);
    assert.equal(readinessModelCalls, 1);
    assert.deepEqual(state, pinnedState);
    assert.deepEqual(new Set(publication.labels.final), new Set(["agent:review", "needs-info", "needs-human"]));
    await assert.rejects(readFile(join(directory, "active-task.lock"), "utf8"), { code: "ENOENT" });
  } finally {
    finishListComments.resolve();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publication removes only the readiness request label when present", async () => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-label-policy-"));
  const state = completedQuestionState("task-label-policy");
  const comments = [];
  const labels = new Set(["agent:readiness", "agent:review", "needs-info"]);
  const github = {
    async ensureLabel() { return true; },
    async listComments() { return comments; },
    async createComment(_repo, _number, body) {
      const created = { id: 42, body, url: "https://example.test/comment/42", created_at: "2026-11-09T00:00:00Z" };
      comments.push(created);
      return created;
    },
    async getIssue() { return { labels: [...labels].map((name) => ({ name })) }; },
    async addLabel(_repo, _number, name) { labels.add(name); },
    async removeLabel(_repo, _number, name) { labels.delete(name); },
  };
  try {
    const publication = await reconcileReadinessPublication({ stateDirectory: directory, taskId: state.taskId, repository: "owner/project", issueNumber: 247, issue: {}, state, github });
    assert.equal(publication.labels.resultLabelCreated, true);
    assert.equal(publication.labels.removedRequestLabel, true);
    assert.deepEqual(new Set(publication.labels.final), new Set(["agent:review", "needs-info", "needs-human"]));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function completedQuestionState(taskId) {
  return {
    taskId,
    status: "needs-human",
    questions: ["Question for issue 312?", "Second question?"],
    history: [{ phase: "readiness", status: "completed", attempt: 1 }],
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
