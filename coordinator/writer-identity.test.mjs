import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { buildRunReport, createIssueReporter } from "./report.ts";
import { createProductionPublication } from "./publication.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const HEAD = "1".repeat(40);
const NEXT = "3".repeat(40);
const task = {
  id: "ident-task",
  title: "T",
  request: "Do it",
  input: { head: HEAD },
};

const client = () => {
  const comments = [];
  return {
    comments,
    async listComments() {
      return comments;
    },
    async createComment(_issue, body) {
      comments.push({ id: comments.length + 1, body });
      return { id: comments.length };
    },
    async updateComment(_issue, id, body) {
      const comment = comments.find((entry) => entry.id === id);
      comment.body = body;
      return { id };
    },
  };
};

function runner(seen = {}) {
  return {
    async run(phase, context) {
      if (phase === "implementation")
        return { result: "implemented", head: NEXT };
      if (phase === "checks") return { result: "passed" };
      seen.review = context;
      return {
        result: "approved",
        reviewedHead: context.currentHead,
      };
    },
  };
}

async function withState(body) {
  const dir = await mkdtemp(join(tmpdir(), "factory-identity-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the gh fallback writer identity is recorded in state and the ended-run report", () =>
  withState(async (dir) => {
    const c = client();
    const writerIdentity = { mode: "gh-fallback", login: "alewando" };
    const reporter = createIssueReporter({
      client: c,
      session: fakeWriterSession({ mode: "gh-fallback" }),
    });
    const state = await runTask(task, runner(), dir, {
      coordinatorIdentity,
      writerIdentity,
      report: { repo: "o/r", issue: 7, reporter },
    });
    assert.deepEqual(state.writerIdentity, writerIdentity);
    assert.match(
      c.comments[0].body,
      /Writer identity: gh fallback \(current gh login: alewando\)/,
    );
    const saved = JSON.parse(
      await readFile(join(dir, "ident-task.json"), "utf8"),
    );
    assert.deepEqual(saved.writerIdentity, writerIdentity);
  }));

test("report states explicit credential and unresolved login without leaking a token", () => {
  const base = { taskId: "x", status: "human-review", history: [] };
  assert.match(
    buildRunReport({
      ...base,
      writerIdentity: { mode: "explicit-credential", login: null },
    }),
    /Writer identity: explicit scoped credential \(gh login not resolved\)/,
  );
  assert.match(
    buildRunReport({
      ...base,
      writerIdentity: { mode: "gh-fallback", login: null },
    }),
    /gh fallback \(gh login not resolved\)/,
  );
  assert.doesNotMatch(buildRunReport(base), /Writer identity/);
});

test("report names a GitHub App writer by its bot login, not as a gh login", () => {
  const report = buildRunReport({
    taskId: "x",
    status: "human-review",
    history: [],
    writerIdentity: { mode: "github-app", login: "factory-fixture[bot]" },
  });
  assert.match(
    report,
    /Writer identity: GitHub App installation token \(bot login: factory-fixture\[bot\]\)/,
  );
  assert.doesNotMatch(report, /gh login|gh fallback/);
});

test("the low-level writer factories fail closed on a session that cannot write", () => {
  const none = fakeWriterSession({ mode: "none" });
  assert.throws(
    () => createIssueReporter({ client: client(), session: none }),
    /writer session that can write/,
  );
  assert.throws(
    () =>
      createProductionPublication({
        repositoryPath: ".",
        tracker: {},
        session: none,
      }),
    /writer session that can write/,
  );
  const publication = createProductionPublication({
    repositoryPath: ".",
    tracker: {},
    session: fakeWriterSession({ mode: "gh-fallback" }),
  });
  assert.ok(publication.git);
});

test("the reviewer receives issue and PR discussion from the injected reader", () =>
  withState(async (dir) => {
    const seen = {};
    const calls = [];
    const discussionReader = async (args) => {
      calls.push(args);
      return ["issue #7 comment (bob): use X"];
    };
    await runTask(task, runner(seen), dir, {
      coordinatorIdentity,
      discussionReader,
    });
    assert.deepEqual(seen.review.discussion, ["issue #7 comment (bob): use X"]);
    assert.equal(calls.length, 1);
    const rendered = await buildPhasePrompt(
      "review",
      { ...task, input: { ...task.input, comments: ["ans"] } },
      { currentHead: NEXT, discussion: seen.review.discussion },
      [],
    );
    assert.match(
      rendered.arguments.discussion,
      /- ans\n- issue #7 comment \(bob\): use X/,
    );
  }));

test("a discussion read failure is recorded and does not fail the run", () =>
  withState(async (dir) => {
    const seen = {};
    const state = await runTask(task, runner(seen), dir, {
      coordinatorIdentity,
      discussionReader: async () => {
        throw new Error("gh down");
      },
    });
    assert.equal(state.status, "human-review");
    assert.deepEqual(seen.review.discussion, []);
    assert.ok(
      state.events.some(
        (event) =>
          event.type === "discussion-read-failed" &&
          /gh down/.test(event.error),
      ),
    );
  }));
