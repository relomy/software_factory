import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import { buildRunReport, type RunReportState } from "./report.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

const implementedHead = "3".repeat(40);
const correctedHead = "4".repeat(40);
const checkFailure = {
  result: "failed",
  findings: ["check-01 exited with code 1"],
};

interface GuardContext {
  baseline?: boolean;
  head?: string;
}
interface NotesContext {
  recordSourceGitNotes(notes: unknown): unknown;
}

// A saved run read back as JSON, checked before the report reads it.
const isReportState = (
  value: unknown,
): value is RunReportState & Record<string, unknown> =>
  isRecord(value) &&
  typeof value.taskId === "string" &&
  Array.isArray(value.history);

// The saved run file of the pilot task.
const readSaved = async (stateDirectory: string) => {
  const saved = readJson(
    await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
  );
  assert.ok(isReportState(saved));
  return saved;
};

// The saved run's full source git diff, which the run evidence stores.
const readDiff = async (stateDirectory: string, path: string) => {
  const diff = readJson(await readFile(join(stateDirectory, path), "utf8"));
  assert.ok(isRecord(diff));
  return diff;
};

function invalidResult(phase: string, head: string) {
  return new InvalidResultError({
    phase,
    turns: [{ kind: "invalid", error: "invalid JSON", blocks: ["{"] }],
    head,
    commits: [{ sha: head }],
    message: "invalid model result after resume",
  });
}

const guardedChecksCases = [
  {
    stage: "baseline checks",
    expectedCalls: ["implementation", "checks", "baseline"],
    run(phase: string, context: GuardContext, guardError: Error) {
      if (phase === "implementation") return implemented(implementedHead);
      assert.equal(phase, "checks");
      if (context.baseline) throw guardError;
      return checkFailure;
    },
  },
  {
    stage: "checks on the kept implementation head",
    expectedCalls: ["implementation", "checks"],
    run(phase: string, context: GuardContext, guardError: Error) {
      if (phase === "implementation")
        throw invalidResult(phase, implementedHead);
      assert.equal(phase, "checks");
      assert.equal(context.head, implementedHead);
      throw guardError;
    },
  },
  {
    stage: "checks on the kept correction head",
    expectedCalls: [
      "implementation",
      "checks",
      "baseline",
      "correction",
      "checks",
    ],
    run(phase: string, context: GuardContext, guardError: Error) {
      if (phase === "implementation") return implemented(implementedHead);
      if (phase === "correction") throw invalidResult(phase, correctedHead);
      assert.equal(phase, "checks");
      if (context.head === correctedHead) throw guardError;
      return context.baseline ? { result: "passed" } : checkFailure;
    },
  },
];

for (const { stage, expectedCalls, run } of guardedChecksCases) {
  test(`a source git change during ${stage} fails the run and saves the full diff`, async (t) => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "factory-source-git-"));
    t.after(() => rm(stateDirectory, { recursive: true, force: true }));
    const changes = Array.from(
      { length: 12 },
      (_, index) => `refs/tags/t${index}: created at ${implementedHead}`,
    );
    const guardError = Object.assign(new Error("source git data changed"), {
      sourceGitChanges: changes,
    });
    const calls: string[] = [];
    const publicationCalls: (string | symbol)[] = [];
    const unexpectedPublication = new Proxy(
      {},
      {
        get: (_target, method) => async () => {
          // The workflow-file check reads the diff before every checks attempt; it publishes nothing.
          if (method === "changedFiles") return [];
          publicationCalls.push(method);
          assert.fail(`unexpected publication method ${String(method)}`);
        },
      },
    );
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: GuardContext) {
            calls.push(context.baseline ? "baseline" : phase);
            return run(phase, context, guardError);
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          publication: {
            git: unexpectedPublication,
            tracker: unexpectedPublication,
          },
        },
      ),
      (error) => error === guardError,
    );
    const saved = await readSaved(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.equal(saved.failedPhase, "checks");
    assert.deepEqual(saved.sourceGitChanges, changes.slice(0, 10));
    assert.ok(saved.sourceGitDiff);
    assert.equal(saved.sourceGitDiff.lines, changes.length);
    const diff = await readDiff(stateDirectory, saved.sourceGitDiff.path);
    assert.deepEqual(diff.changes, changes);
    assert.deepEqual(calls, expectedCalls);
    assert.deepEqual(publicationCalls, []);
  });
}

test("a source git change ends the run failed with the diff in state and report", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-test-"),
  );
  const changes = ["refs/heads/main: aaa -> bbb", 'HEAD: "x" -> "y"'];
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: changes,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /source git data changed/,
    );
    const saved = await readSaved(stateDirectory);
    assert.equal(saved.status, "failed");
    assert.deepEqual(saved.sourceGitChanges, changes);
    assert.match(
      buildRunReport(saved),
      /Source repository git changes[\s\S]*- refs\/heads\/main: aaa -> bbb[\s\S]*- HEAD: "x" -> "y"/,
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("informational source git notes are recorded in state and the report without failing the run", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-notes-test-"),
  );
  const note = "refs/remotes/origin/main: aaa -> bbb";
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string, context: NotesContext) {
            await context.recordSourceGitNotes([note]);
            throw new Error("later failure");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /later failure/,
    );
    const saved = await readSaved(stateDirectory);
    assert.deepEqual(saved.sourceGitInformational, [note]);
    assert.equal(saved.sourceGitChanges, undefined);
    assert.match(
      buildRunReport(saved),
      /Remote-tracking refs changed[\s\S]*- refs\/remotes\/origin\/main: aaa -> bbb/,
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a source git change set longer than the preview is stored in full as run evidence, and the state and report keep a preview and a pointer", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-source-git-full-test-"),
  );
  const changes = Array.from(
    { length: 25 },
    (_, i) => `packed-refs: + ${String(i).padStart(40, "0")} refs/tags/t${i}`,
  );
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw Object.assign(new Error("source git data changed"), {
              sourceGitChanges: changes,
            });
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /source git data changed/,
    );
    const saved = await readSaved(stateDirectory);
    assert.deepEqual(saved.sourceGitChanges, changes.slice(0, 10));
    assert.ok(saved.sourceGitDiff);
    assert.equal(saved.sourceGitDiff.lines, 25);
    const stored = await readDiff(stateDirectory, saved.sourceGitDiff.path);
    const diffPath = saved.sourceGitDiff.path;
    assert.deepEqual(stored.changes, changes);
    // The failed phase lists it with its other evidence, which the CLI prints.
    const last = saved.history?.at(-1);
    assert.ok(isRecord(last));
    assert.ok(Array.isArray(last.evidence));
    assert.ok(
      last.evidence.some((item) => isRecord(item) && item.path === diffPath),
    );
    const report = buildRunReport(saved);
    assert.match(report, /15 more lines/);
    assert.match(report, new RegExp(diffPath));
    assert.doesNotMatch(report, /refs\/tags\/t24/);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
