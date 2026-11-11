import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import {
  answerTaskId,
  continueFromHumanAnswer,
  readinessTaskId,
  reconcileReadinessPublication,
  runReadinessCommand,
} from "./readiness.mjs";
import { acquireLease, releaseLease, runTask } from "./engine.mjs";

test("readiness task identity is reusable for issues other than 247", () => {
  assert.equal(
    readinessTaskId("relomy/dk_results", 312),
    "github-relomy-dk-results-issue-312-readiness"
  );
  assert.equal(
    readinessTaskId("owner/project", 4),
    "github-owner-project-issue-4-readiness"
  );
});

test("answer continuation pins an identified comment, starts a linked child identity once, and preserves the question evidence", async () => {
  const fixture = await answerFixture();
  try {
    const before = structuredClone(fixture.parent);
    const first = await continueFromHumanAnswer(fixture.args);
    assert.equal(first.duplicate, false);
    assert.equal(
      first.taskId,
      answerTaskId(
        fixture.taskId,
        fixture.issueNumber,
        "201",
        fixture.digest("Answer")
      )
    );
    const second = await continueFromHumanAnswer(fixture.args);
    assert.equal(second.duplicate, true);
    assert.equal(second.recoverable, true);
    assert.equal(second.taskId, first.taskId);
    assert.deepEqual(fixture.parent.history, before.history);
    const saved = await fixture.savedParent();
    assert.equal(
      saved.history[0].result.questions[0],
      "Which behavior should this use?"
    );
    assert.equal(
      saved.events.filter((event) => event.type === "human-answer-dispatched")
        .length,
      1
    );
    const child = JSON.parse(await readFile(first.taskPath, "utf8"));
    assert.match(child.request, /Answer comment ID: 201/u);
    assert.match(child.request, /Which behavior should this use\?/u);
    assert.match(child.request, /Answer content SHA-256/u);
    const pin = JSON.parse(
      await readFile(
        join(fixture.directory, saved.answerRuns[0].pinPath),
        "utf8"
      )
    );
    assert.equal(pin.digest, fixture.digest("Answer"));
    assert.equal(pin.question.attempt, 1);
    assert.equal(pin.commentId, "201");
  } finally {
    await fixture.cleanup();
  }
});

test("a published legacy parent continues by its explicit task identity without changing its saved evidence", async () => {
  const fixture = await answerFixture(
    "dk-results-issue-247-readiness-attempt3",
    "relomy/dk_results",
    247
  );
  try {
    const parentRequestPath = join(
      fixture.directory,
      "issue-247-task-attempt3.json"
    );
    await writeFile(
      parentRequestPath,
      await readFile(
        join(fixture.directory, "requests", `${fixture.taskId}.json`)
      )
    );
    await rm(join(fixture.directory, "requests"), {
      recursive: true,
      force: true,
    });
    const attemptPublicationPath = join(
      fixture.directory,
      `publication-${fixture.taskId}-readiness-1.json`
    );
    const legacyPublicationPath = join(
      fixture.directory,
      `publication-${fixture.taskId}.json`
    );
    await writeFile(
      legacyPublicationPath,
      await readFile(attemptPublicationPath)
    );
    await rm(attemptPublicationPath);
    const paths = [
      join(fixture.directory, `${fixture.taskId}.json`),
      parentRequestPath,
      legacyPublicationPath,
    ];
    const before = await Promise.all(paths.map((path) => readFile(path)));
    const result = await continueFromHumanAnswer({
      ...fixture.args,
      parentRequestPath,
    });
    assert.equal(result.duplicate, false);
    const child = JSON.parse(await readFile(result.taskPath, "utf8"));
    assert.equal(child.input.answerLineage.rootTaskId, fixture.taskId);
    assert.deepEqual(
      await Promise.all(paths.map((path) => readFile(path))),
      before
    );
    await assert.rejects(
      continueFromHumanAnswer({
        ...fixture.args,
        parentRequestPath,
        repository: "other/project",
      }),
      /Legacy answer continuation requires/u
    );
    assert.deepEqual(
      await Promise.all(paths.map((path) => readFile(path))),
      before
    );
  } finally {
    await fixture.cleanup();
  }
});

test("an answer creates a new terminal run while the ended parent attempt stays intact", async () => {
  const fixture = await answerFixture();
  try {
    const originalHistory = structuredClone(fixture.parent.history);
    const dispatched = await continueFromHumanAnswer(fixture.args);
    const task = JSON.parse(await readFile(dispatched.taskPath, "utf8"));
    const child = await runTask(
      task,
      {
        async run() {
          return { result: "question", questions: ["One more detail?"] };
        },
      },
      fixture.directory,
      {
        coordinatorIdentity: { commit: "coordinator-test" },
        readinessOnly: true,
        executionConfig: {
          runner: "fixture",
          checkCommands: [],
          readinessOnly: true,
        },
      }
    );
    assert.equal(child.taskId, dispatched.taskId);
    assert.equal(child.status, "needs-human");
    assert.equal(child.answerLineage.rootTaskId, fixture.taskId);
    assert.deepEqual(
      child.history.map(({ phase }) => phase),
      ["readiness"]
    );
    const duplicate = await continueFromHumanAnswer(fixture.args);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.recoverable, false);
    assert.equal(duplicate.status, "needs-human");
    const parent = await fixture.savedParent();
    assert.equal(parent.status, "needs-human");
    assert.deepEqual(parent.history, originalHistory);
  } finally {
    await fixture.cleanup();
  }
});

test("edited answers require explicit repinning and retain prior pin and run evidence", async () => {
  const fixture = await answerFixture();
  try {
    const first = await continueFromHumanAnswer(fixture.args);
    fixture.comments[1].body = "Edited answer";
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /edited since pinning/u
    );
    const updated = await continueFromHumanAnswer({
      ...fixture.args,
      repinAnswer: true,
    });
    assert.equal(updated.duplicate, false);
    assert.notEqual(updated.taskId, first.taskId);
    const saved = await fixture.savedParent();
    assert.equal(saved.answerRuns.length, 2);
    const pin = JSON.parse(
      await readFile(
        join(fixture.directory, saved.answerRuns[1].pinPath),
        "utf8"
      )
    );
    assert.equal(pin.digest, fixture.digest("Edited answer"));
    assert.equal(pin.revisions.length, 1);
    assert.equal(pin.revisions[0].body, "Answer");
  } finally {
    await fixture.cleanup();
  }
});

test("missing, factory-authored, and superseded answer comments are refused", async () => {
  const fixture = await answerFixture();
  try {
    await assert.rejects(
      continueFromHumanAnswer({ ...fixture.args, answerCommentId: "404" }),
      /does not exist/u
    );
    fixture.comments[1].body =
      "<!-- software-factory-readiness:another-task/readiness-2 -->\nAnswer";
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /Factory-authored/u
    );
    fixture.comments[1].body = "Answer";
    fixture.comments[1].created_at = "2026-11-08T00:00:00Z";
    await assert.rejects(continueFromHumanAnswer(fixture.args), /predates/u);
    assert.equal((await fixture.savedParent()).answerRuns, undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("edited readiness question comments cannot be used as the parent question", async () => {
  const fixture = await answerFixture();
  try {
    fixture.comments[0].body += " Edited";
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /edited after publication/u
    );
    assert.equal((await fixture.savedParent()).answerRuns, undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("legacy publication without a digest verifies the canonical question body", async () => {
  const fixture = await answerFixture();
  try {
    const publicationPath = join(
      fixture.directory,
      `publication-${fixture.taskId}-readiness-1.json`
    );
    const publication = JSON.parse(await readFile(publicationPath, "utf8"));
    delete publication.comment.bodyDigest;
    await writeFile(publicationPath, JSON.stringify(publication));
    fixture.comments[0].body += " Edited";
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /edited after publication/u
    );
    assert.equal((await fixture.savedParent()).answerRuns, undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("the selected answer must belong to the saved current question attempt and target issue", async () => {
  const fixture = await answerFixture();
  try {
    const parentPath = join(fixture.directory, `${fixture.taskId}.json`);
    const changedQuestion = await fixture.savedParent();
    changedQuestion.questions = ["A different question?"];
    await writeFile(parentPath, JSON.stringify(changedQuestion));
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /current human question/u
    );
    changedQuestion.questions = ["Which behavior should this use?"];
    await writeFile(parentPath, JSON.stringify(changedQuestion));
    await assert.rejects(
      continueFromHumanAnswer({
        ...fixture.args,
        issueNumber: 10,
        issue: { ...fixture.issue, number: 10 },
      }),
      /not linked to this issue|matching published task/u
    );
    assert.equal((await fixture.savedParent()).answerRuns, undefined);
  } finally {
    await fixture.cleanup();
  }
});

test("answer continuation rejects changed issue requirements and a held task lease without state changes", async () => {
  const fixture = await answerFixture();
  try {
    const lease = await acquireLease(fixture.directory, fixture.taskId);
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /single-active-task lease/u
    );
    await releaseLease(lease, fixture.taskId);
    const before = await readFile(
      join(fixture.directory, `${fixture.taskId}.json`),
      "utf8"
    );
    fixture.issue.body = "Changed requirements";
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /requirements changed/u
    );
    assert.equal(
      await readFile(join(fixture.directory, `${fixture.taskId}.json`), "utf8"),
      before
    );
  } finally {
    await fixture.cleanup();
  }
});

test("answer-driven runs stop at their cap and duplicate dispatch creates no additional run", async () => {
  const fixture = await answerFixture();
  try {
    for (let index = 0; index < 3; index += 1) {
      const comment = {
        ...fixture.comments[1],
        id: String(201 + index),
        body: `Answer ${index}`,
        created_at: `2026-11-09T00:0${index + 1}:00Z`,
      };
      fixture.comments.push(comment);
      await continueFromHumanAnswer({
        ...fixture.args,
        answerCommentId: comment.id,
      });
    }
    const history = structuredClone(fixture.parent.history);
    const duplicate = await continueFromHumanAnswer({
      ...fixture.args,
      answerCommentId: "201",
    });
    assert.equal(duplicate.duplicate, true);
    const fourth = {
      ...fixture.comments[1],
      id: "204",
      body: "Fourth answer",
      created_at: "2026-11-09T00:04:00Z",
    };
    fixture.comments.push(fourth);
    await assert.rejects(
      continueFromHumanAnswer({ ...fixture.args, answerCommentId: "204" }),
      /run limit \(3\)/u
    );
    const saved = await fixture.savedParent();
    assert.equal(saved.answerRuns.length, 3);
    assert.deepEqual(saved.history, history);
  } finally {
    await fixture.cleanup();
  }
});

test("publication retry reconciles its marker and preserves unrelated labels", async () => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-publication-"));
  const state = completedQuestionState("task-other-issue");
  const comments = [];
  const labels = new Set(["needs-info", "bug"]);
  let creates = 0;
  const github = {
    async listComments() {
      return comments;
    },
    async createComment(_repo, _number, body) {
      creates += 1;
      const created = {
        id: creates,
        body,
        url: `https://example.test/comment/${creates}`,
        created_at: "2026-11-09T00:00:00Z",
      };
      comments.push(created);
      return created;
    },
    async ensureLabel() {
      return false;
    },
    async getIssue() {
      return { labels: [...labels].map((name) => ({ name })) };
    },
    async addLabel(_repo, _number, name) {
      labels.add(name);
    },
    async removeLabel(_repo, _number, name) {
      labels.delete(name);
    },
  };
  try {
    const args = {
      stateDirectory: directory,
      taskId: state.taskId,
      repository: "owner/project",
      issueNumber: 312,
      issue: {},
      state,
      github,
    };
    const first = await reconcileReadinessPublication(args);
    const second = await reconcileReadinessPublication(args);
    assert.equal(creates, 1);
    assert.equal(first.comment.url, "https://example.test/comment/1");
    assert.equal(second.comment.url, first.comment.url);
    assert.deepEqual(
      new Set(second.labels.final),
      new Set(["needs-info", "bug", "needs-human"])
    );
    assert.equal(second.labels.removedRequestLabel, false);
    const saved = JSON.parse(
      await readFile(
        join(directory, "publication-task-other-issue-readiness-1.json"),
        "utf8"
      )
    );
    assert.equal(saved.status, "published");
    assert.equal(saved.labels.addedResultLabel, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("publication retry after comment succeeds but label operation fails does not duplicate the comment", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "readiness-partial-publication-")
  );
  const state = completedQuestionState("task-partial");
  const comments = [];
  const labels = new Set(["needs-info"]);
  let creates = 0;
  let failLabel = true;
  const github = {
    async listComments() {
      return comments;
    },
    async createComment(_repo, _number, body) {
      creates += 1;
      const created = {
        id: creates,
        body,
        url: `https://example.test/comment/${creates}`,
        created_at: "2026-11-09T00:00:00Z",
      };
      comments.push(created);
      return created;
    },
    async ensureLabel() {
      return false;
    },
    async getIssue() {
      return { labels: [...labels].map((name) => ({ name })) };
    },
    async addLabel(_repo, _number, name) {
      if (failLabel) throw new Error("simulated label API failure");
      labels.add(name);
    },
    async removeLabel(_repo, _number, name) {
      labels.delete(name);
    },
  };
  try {
    const args = {
      stateDirectory: directory,
      taskId: state.taskId,
      repository: "owner/project",
      issueNumber: 9,
      issue: {},
      state,
      github,
    };
    await assert.rejects(
      reconcileReadinessPublication(args),
      /simulated label API failure/
    );
    failLabel = false;
    const recovered = await reconcileReadinessPublication(args);
    assert.equal(creates, 1);
    assert.equal(recovered.comment.url, "https://example.test/comment/1");
    assert.deepEqual(
      new Set(recovered.labels.final),
      new Set(["needs-info", "needs-human"])
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent publishers share the task lease and do not duplicate comments or readiness work", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "readiness-concurrent-publication-")
  );
  const state = completedQuestionState("task-concurrent");
  const pinnedState = structuredClone(state);
  const comments = [];
  const labels = new Set(["agent:review", "needs-info"]);
  const enteredListComments = deferred();
  const finishListComments = deferred();
  let creates = 0;
  const readinessModelCalls = 1;
  const github = {
    async ensureLabel() {
      return false;
    },
    async listComments() {
      enteredListComments.resolve();
      await finishListComments.promise;
      return comments;
    },
    async createComment(_repo, _number, body) {
      creates += 1;
      const created = {
        id: creates,
        body,
        url: `https://example.test/comment/${creates}`,
        created_at: "2026-11-09T00:00:00Z",
      };
      comments.push(created);
      return created;
    },
    async getIssue() {
      return { labels: [...labels].map((name) => ({ name })) };
    },
    async addLabel(_repo, _number, name) {
      labels.add(name);
    },
    async removeLabel(_repo, _number, name) {
      labels.delete(name);
    },
  };
  try {
    const args = {
      stateDirectory: directory,
      taskId: state.taskId,
      repository: "owner/project",
      issueNumber: 9,
      issue: {},
      state,
      github,
    };
    const first = reconcileReadinessPublication(args);
    await enteredListComments.promise;
    await assert.rejects(
      reconcileReadinessPublication(args),
      /Another task holds the single-active-task lease/
    );
    finishListComments.resolve();
    const publication = await first;
    assert.equal(creates, 1);
    assert.equal(comments.length, 1);
    assert.equal(readinessModelCalls, 1);
    assert.deepEqual(state, pinnedState);
    assert.deepEqual(
      new Set(publication.labels.final),
      new Set(["agent:review", "needs-info", "needs-human"])
    );
    await assert.rejects(
      readFile(join(directory, "active-task.lock"), "utf8"),
      { code: "ENOENT" }
    );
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
    async ensureLabel() {
      return true;
    },
    async listComments() {
      return comments;
    },
    async createComment(_repo, _number, body) {
      const created = {
        id: 42,
        body,
        url: "https://example.test/comment/42",
        created_at: "2026-11-09T00:00:00Z",
      };
      comments.push(created);
      return created;
    },
    async getIssue() {
      return { labels: [...labels].map((name) => ({ name })) };
    },
    async addLabel(_repo, _number, name) {
      labels.add(name);
    },
    async removeLabel(_repo, _number, name) {
      labels.delete(name);
    },
  };
  try {
    const publication = await reconcileReadinessPublication({
      stateDirectory: directory,
      taskId: state.taskId,
      repository: "owner/project",
      issueNumber: 247,
      issue: {},
      state,
      github,
    });
    assert.equal(publication.labels.resultLabelCreated, true);
    assert.equal(publication.labels.removedRequestLabel, true);
    assert.deepEqual(
      new Set(publication.labels.final),
      new Set(["agent:review", "needs-info", "needs-human"])
    );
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

async function answerFixture(
  taskIdOverride,
  repository = "owner/project",
  issueNumber = 9
) {
  const directory = await mkdtemp(join(tmpdir(), "readiness-answer-"));
  const taskId = taskIdOverride ?? readinessTaskId(repository, issueNumber);
  const issue = {
    number: issueNumber,
    state: "OPEN",
    title: "Question",
    body: "Original requirements",
    url: "https://example.test/issues/9",
  };
  const parent = {
    taskId,
    status: "needs-human",
    questions: ["Which behavior should this use?"],
    inputIdentity: { specRevision: "b".repeat(40) },
    events: [{ type: "task-started" }],
    history: [
      {
        phase: "readiness",
        status: "completed",
        attempt: 1,
        result: {
          result: "question",
          questions: ["Which behavior should this use?"],
        },
      },
    ],
  };
  const question = {
    id: "100",
    body: `<!-- software-factory-readiness:${taskId}/readiness-1 -->\n### Readiness questions\n\n- Which behavior should this use?\n\nPlease answer these questions before implementation proceeds.`,
    created_at: "2026-11-09T00:00:00Z",
    html_url: "https://example.test/comment/100",
  };
  const answer = {
    id: "201",
    body: "Answer",
    created_at: "2026-11-09T00:01:00Z",
    html_url: "https://example.test/comment/201",
  };
  const comments = [question, answer];
  await mkdir(join(directory, "requests"), { recursive: true });
  await writeFile(join(directory, `${taskId}.json`), JSON.stringify(parent));
  await writeFile(
    join(directory, "requests", `${taskId}.json`),
    JSON.stringify({
      id: taskId,
      title: issue.title,
      request: issue.body,
      input: { head: "a".repeat(40), specRevision: "b".repeat(40) },
    })
  );
  await writeFile(
    join(directory, `publication-${taskId}-readiness-1.json`),
    JSON.stringify({
      taskId,
      identity: `${taskId}/readiness-1`,
      repository,
      issueNumber,
      status: "published",
      comment: {
        id: "100",
        url: question.html_url,
        bodyDigest: createHash("sha256").update(question.body).digest("hex"),
      },
    })
  );
  const github = {
    async listComments(repo, number) {
      assert.equal(repo, repository);
      assert.equal(number, issueNumber);
      return comments;
    },
  };
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  return {
    directory,
    taskId,
    issueNumber,
    issue,
    parent,
    comments,
    digest,
    args: {
      stateDirectory: directory,
      taskId,
      repository,
      issueNumber,
      issue,
      answerCommentId: "201",
      github,
    },
    async savedParent() {
      return JSON.parse(
        await readFile(join(directory, `${taskId}.json`), "utf8")
      );
    },
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// A needs-human end that is not a question (a reason kind other than `question`, no `questions`) is
// ignored by readiness: it is not published and no answer can continue it.
test("a needs-human end with no questions is not published (readiness publish)", async () => {
  const root = await mkdtemp(join(tmpdir(), "readiness-no-questions-"));
  const originalPath = process.env.PATH;
  try {
    const bin = join(root, "bin");
    const repo = join(root, "repo");
    const stateDirectory = join(root, "state");
    await mkdir(bin);
    await mkdir(repo);
    await mkdir(stateDirectory);
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh\necho '{"number":9,"title":"T","body":"B","state":"OPEN","url":"u","labels":[],"comments":[]}'\n`,
      { mode: 0o755 }
    );
    for (const args of [
      ["init", "--quiet"],
      ["remote", "add", "origin", "https://github.com/owner/project.git"],
    ])
      execFileSync("git", args, { cwd: repo });
    const taskId = readinessTaskId("owner/project", 9);
    await writeFile(
      join(stateDirectory, `${taskId}.json`),
      JSON.stringify({
        taskId,
        status: "needs-human",
        reasonKind: "invalid-pr-text",
        reason: "Review commit changed the pull request but omitted prTitle",
        history: [],
      })
    );
    process.env.PATH = `${bin}:${originalPath}`;
    await assert.rejects(
      runReadinessCommand([
        "publish",
        "--repo",
        repo,
        "--issue",
        "9",
        "--task-id",
        taskId,
        "--state-dir",
        stateDirectory,
      ]),
      /no completed needs-human questions to publish/u
    );
  } finally {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("a needs-human end with no questions is not continued from an answer", async () => {
  const fixture = await answerFixture();
  try {
    delete fixture.parent.questions;
    fixture.parent.reasonKind = "invalid-pr-text";
    await writeFile(
      join(fixture.directory, `${fixture.taskId}.json`),
      JSON.stringify(fixture.parent)
    );
    await assert.rejects(
      continueFromHumanAnswer(fixture.args),
      /is not waiting for a human answer/u
    );
  } finally {
    await fixture.cleanup();
  }
});
