import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import type { RunTaskInput } from "./run-task-types.ts";
import type { WriterIdentity } from "./writer-session.ts";
import { buildPhasePrompt } from "./prompts.ts";
import { buildRunReport, createIssueReporter } from "./report.ts";
import { createProductionPublication } from "./publication.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const HEAD = "1".repeat(40);
const NEXT = "3".repeat(40);
const task: RunTaskInput = {
  id: "ident-task",
  title: "T",
  request: "Do it",
  input: { head: HEAD },
};

const client = () => {
  const comments: { id: number; body: string }[] = [];
  return {
    comments,
    async listComments() {
      return comments;
    },
    async createComment(_issue: unknown, body: string) {
      comments.push({ id: comments.length + 1, body });
      return { id: comments.length };
    },
    async updateComment(_issue: unknown, id: number, body: string) {
      const comment = comments.find((entry) => entry.id === id);
      assert.ok(comment);
      comment.body = body;
      return { id };
    },
  };
};

interface ReviewContext {
  currentHead?: string;
  discussion?: string[];
}

function runner(seen: { review?: ReviewContext } = {}) {
  return {
    async run(phase: string, context: ReviewContext) {
      if (phase === "implementation")
        return { result: "implemented", head: NEXT };
      if (phase === "checks") return { result: "passed" };
      seen.review = context;
      return {
        result: "reviewed",
        reviewedHead: context.currentHead,
      };
    },
  };
}

async function withState(body: (dir: string) => Promise<void>) {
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
    const writerIdentity: WriterIdentity = {
      mode: "gh-fallback",
      login: "alewando",
    };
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
    assert.ok(c.comments[0]);
    assert.match(
      c.comments[0].body,
      /Writer identity: gh fallback \(current gh login: alewando\)/,
    );
    const saved = readJson(
      await readFile(join(dir, "ident-task.json"), "utf8"),
    );
    assert.ok(isRecord(saved));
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
    () =>
      createIssueReporter({
        client: client(),
        // @ts-expect-error TS2322: a `none` session, on purpose
        session: none,
      }),
    /writer session that can write/,
  );
  assert.throws(
    () =>
      createProductionPublication({
        repositoryPath: ".",
        // @ts-expect-error TS2739: the tracker is not under test
        tracker: {},
        // @ts-expect-error TS2322: a `none` session, on purpose
        session: none,
      }),
    /writer session that can write/,
  );
  const publication = createProductionPublication({
    repositoryPath: ".",
    // @ts-expect-error TS2739: the tracker is not under test
    tracker: {},
    session: fakeWriterSession({ mode: "gh-fallback" }),
  });
  assert.ok(publication.git);
});

test("the reviewer receives issue and PR discussion from the injected reader", () =>
  withState(async (dir) => {
    const seen: { review?: ReviewContext } = {};
    const calls: unknown[] = [];
    const discussionReader = async (args: unknown) => {
      calls.push(args);
      return ["issue #7 comment (bob): use X"];
    };
    await runTask(task, runner(seen), dir, {
      coordinatorIdentity,
      discussionReader,
    });
    assert.ok(seen.review);
    assert.deepEqual(seen.review.discussion, ["issue #7 comment (bob): use X"]);
    assert.equal(calls.length, 1);
    const rendered = await buildPhasePrompt(
      "review",
      { ...task, input: { ...task.input, comments: ["ans"] } },
      { currentHead: NEXT, discussion: seen.review.discussion },
      [],
    );
    assert.ok(rendered.arguments.discussion);
    assert.match(
      rendered.arguments.discussion,
      /- ans\n- issue #7 comment \(bob\): use X/,
    );
  }));

test("a discussion read failure is recorded and does not fail the run", () =>
  withState(async (dir) => {
    const seen: { review?: ReviewContext } = {};
    const state = await runTask(task, runner(seen), dir, {
      coordinatorIdentity,
      discussionReader: async () => {
        throw new Error("gh down");
      },
    });
    assert.equal(state.status, "human-review");
    assert.ok(seen.review);
    assert.deepEqual(seen.review.discussion, []);
    assert.ok(
      state.events.some(
        (event) =>
          event.type === "discussion-read-failed" &&
          typeof event.error === "string" &&
          /gh down/.test(event.error),
      ),
    );
  }));
