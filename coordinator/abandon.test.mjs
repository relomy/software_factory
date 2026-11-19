// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import {
  abandonExecution,
  contentDigest,
  runAbandonCommand,
} from "./abandon.mjs";
import { runTask } from "./engine.mjs";
import { classifyRecovery } from "./recovery-classification.mjs";
import { exploreFixture } from "./fixtures/explore.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const task = {
  id: "independent-task",
  title: "Independent request",
  request: "Implement the described behavior.",
  input: {},
};
const editedHead = "4".repeat(40);

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withEnvironment(body) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-abandon-"));
  const source = await mkdtemp(join(tmpdir(), "factory-abandon-source-"));
  try {
    git(source, "init", "-q", "-b", "main");
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(join(source, "file.txt"), "one\n");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "one");
    const startingCommit = git(source, "rev-parse", "main");
    const metadata = {
      version: 1,
      repositoryPath: "/run/repository",
      sourcePath: source,
      startingCommit,
      currentHead: startingCommit,
      taskRef: "refs/heads/factory/independent-task",
      status: "initialized",
    };
    await body({ stateDirectory, source, startingCommit, metadata });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
}

const statePathOf = (stateDirectory) => join(stateDirectory, `${task.id}.json`);
const lockPathOf = (stateDirectory) => join(stateDirectory, "active-task.lock");

const exists = (path) =>
  stat(path).then(
    () => true,
    () => false
  );

const hookGate = async () => ({ detected: false, evidence: [] });

// A record exactly as a crash would strand it: the file as it was saved when the review phase started.
async function strandedRunningRun({
  stateDirectory,
  source,
  startingCommit,
  metadata,
}) {
  const path = statePathOf(stateDirectory);
  let snapshot;
  await assert.rejects(
    runTask(
      task,
      {
        async run(phase, context) {
          if (phase === "implementation") {
            await context.recordTaskWorkspace("/run/repository/workspace");
            return { result: "implemented", head: editedHead };
          }
          if (phase === "checks") return { result: "passed" };
          snapshot = await readFile(path, "utf8");
          throw new Error("simulated crash");
        },
      },
      stateDirectory,
      {
        coordinatorIdentity,
        startFromMain: { repositoryPath: source },
        hookGate,
        async initializeRunRepository({ record }) {
          await record(metadata);
          return metadata;
        },
      }
    ),
    /simulated crash/u
  );
  await writeFile(path, snapshot);
  assert.equal(JSON.parse(snapshot).status, "running");
  assert.equal(JSON.parse(snapshot).history.at(-1).status, "started");
  return { path, startingCommit };
}

async function savedChecksFailedRun({ stateDirectory, source, metadata }) {
  const aborted = new AbortController();
  const state = await runTask(
    task,
    {
      async run(phase, context) {
        if (phase === "implementation") {
          await context.recordTaskWorkspace("/run/repository/workspace");
          return { result: "implemented", head: editedHead };
        }
        aborted.abort();
        return { result: "failed", findings: ["lint"] };
      },
    },
    stateDirectory,
    {
      coordinatorIdentity,
      startFromMain: { repositoryPath: source },
      signal: aborted.signal,
      async initializeRunRepository({ record }) {
        await record(metadata);
        return metadata;
      },
    }
  );
  assert.equal(state.status, "checks-failed");
  return statePathOf(stateDirectory);
}

const operatorInput = (raw, extra = {}) => ({
  taskId: task.id,
  reason: "coordinator crashed; inspected and stopped",
  evidence: "operator-notes/2026-11-15",
  attestStopped: true,
  expectedDigest: contentDigest(raw),
  ...extra,
});

async function abandon(stateDirectory, extra = {}) {
  const raw = await readFile(statePathOf(stateDirectory), "utf8");
  return abandonExecution({
    stateDirectory,
    ...operatorInput(raw),
    ...extra,
  });
}

const withoutEvents = ({ events: _events, ...rest }) => rest;

test("a stranded running engine run becomes failed with its prior phase, history and work retained", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = JSON.parse(await readFile(path, "utf8"));
    const result = await abandon(environment.stateDirectory, {
      now: () => new Date("2026-11-15T12:00:00Z"),
    });
    const after = JSON.parse(await readFile(path, "utf8"));
    assert.equal(after.status, "failed");
    assert.equal(after.currentPhase, "finished");
    assert.equal(after.failedPhase, "review");
    assert.equal(after.finishedAt, "2026-11-15T12:00:00.000Z");
    assert.match(
      after.error,
      /abandoned by the operator.*inspected and stopped/u
    );
    // Unfinished started entries, the implementation result, repository, head and every other fact survive.
    assert.deepEqual(after.history, before.history);
    assert.equal(after.history.at(-1).status, "started");
    assert.deepEqual(after.runRepository, before.runRepository);
    assert.deepEqual(after.implementationReport, before.implementationReport);
    assert.equal(after.currentHead, before.currentHead);
    assert.equal(after.report, undefined);
    const added = after.events.slice(before.events.length);
    assert.equal(added.length, 1);
    assert.deepEqual(added[0], result.event);
    assert.equal(added[0].type, "operator-abandoned");
    assert.equal(added[0].at, "2026-11-15T12:00:00.000Z");
    assert.equal(added[0].reason, "coordinator crashed; inspected and stopped");
    assert.equal(added[0].execution.taskId, task.id);
    assert.equal(added[0].execution.kind, "engine");
    assert.match(added[0].execution.contentDigest, /^[a-f0-9]{64}$/u);
    assert.equal(added[0].prior.outcome, "running");
    assert.equal(added[0].prior.phase, "review");
    assert.equal(added[0].attestation.stoppedWorkAttested, true);
    assert.equal(added[0].attestation.evidence, "operator-notes/2026-11-15");
    assert.equal(
      result.contentDigest,
      contentDigest(await readFile(path, "utf8"))
    );
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
    // Retained evidence stays; abandonment adds no temporary file, report or cleanup artifact.
    assert.equal(
      (await readdir(environment.stateDirectory)).some((name) =>
        /\.tmp$|report|\.lock$/u.test(name)
      ),
      false
    );
  }));

test("every existing terminal engine outcome keeps its status, error, finish time, findings and report", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const running = JSON.parse(await readFile(path, "utf8"));
    for (const status of [
      "failed",
      "checks-failed",
      "needs-human",
      "human-review",
      "triage",
      "readiness-complete",
    ]) {
      const saved = {
        ...running,
        status,
        currentPhase: "finished",
        finishedAt: "2026-11-14T08:00:00.000Z",
        error: `original ${status} error`,
        findings: [`${status} finding`],
        report: { status: "posted", url: "https://example.invalid/report" },
      };
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(path, JSON.stringify(saved));
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await abandon(environment.stateDirectory);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const after = JSON.parse(await readFile(path, "utf8"));
      assert.deepEqual(withoutEvents(after), withoutEvents(saved), status);
      const event = after.events.at(-1);
      assert.equal(event.type, "operator-abandoned");
      assert.equal(event.prior.outcome, status);
      assert.equal(event.prior.error, `original ${status} error`);
      assert.equal(event.prior.finishedAt, "2026-11-14T08:00:00.000Z");
    }
  }));

test("refuses without a reason, attestation, evidence reference or expected digest, before touching anything", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    for (const [name, override] of [
      ["missing reason", { reason: undefined }],
      ["blank reason", { reason: "   " }],
      ["missing attestation", { attestStopped: undefined }],
      ["false attestation", { attestStopped: false }],
      ["missing evidence reference", { evidence: "" }],
      ["missing digest", { expectedDigest: undefined }],
      ["malformed digest", { expectedDigest: "abc" }],
      ["missing task id", { taskId: undefined }],
      ["unsafe task id", { taskId: "../elsewhere" }],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        abandonExecution({
          stateDirectory: environment.stateDirectory,
          ...operatorInput(before, override),
        }),
        /Abandonment requires/u,
        name
      );
    }
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
  }));

test("refuses a changed record, an unknown or mismatched identity, and a second abandonment", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    const attempt = (extra) =>
      abandonExecution({
        stateDirectory: environment.stateDirectory,
        ...operatorInput(before, extra),
      });
    await assert.rejects(
      attempt({ expectedDigest: "0".repeat(64) }),
      /changed since it was inspected/u
    );
    await assert.rejects(
      attempt({ taskId: "no-such-task" }),
      /No saved state record exists for task no-such-task/u
    );
    await assert.rejects(
      abandonExecution({
        stateDirectory: join(environment.stateDirectory, "absent"),
        ...operatorInput(before),
      }),
      /does not exist/u
    );
    assert.equal(
      await exists(join(environment.stateDirectory, "absent")),
      false
    );
    // An expected execution identity that the record does not carry.
    await assert.rejects(
      attempt({ expectedRunId: "someone-else" }),
      /carries no execution identity/u
    );
    for (const [name, edit, pattern] of [
      [
        "record names another task",
        (state) => ({ ...state, taskId: "another-task" }),
        /task identity does not match/u,
      ],
      [
        "unknown execution kind",
        (state) => ({ ...state, kind: "mystery" }),
        /neither an engine nor an Explore/u,
      ],
      [
        "no status",
        ({ status: _status, ...state }) => state,
        /neither an engine nor an Explore/u,
      ],
    ]) {
      const edited = JSON.stringify(edit(JSON.parse(before)));
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(path, edited);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        attempt({ expectedDigest: contentDigest(edited) }),
        pattern,
        name
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(path, "utf8"), edited, name);
    }
    await writeFile(path, before);
    // A recorded diagnostics identity must be supplied and must match.
    const linked = JSON.parse(before);
    linked.diagnosticsRunIds = ["run-1"];
    linked.events.push({ type: "diagnostics-linked", runId: "run-1" });
    const linkedText = JSON.stringify(linked);
    await writeFile(path, linkedText);
    const identified = (extra) =>
      attempt({ expectedDigest: contentDigest(linkedText), ...extra });
    await assert.rejects(identified({}), /supply it as --expected-run-id/u);
    await assert.rejects(
      identified({ expectedRunId: "run-2" }),
      /supply it as --expected-run-id/u
    );
    assert.equal(await readFile(path, "utf8"), linkedText);
    const result = await identified({ expectedRunId: "run-1" });
    assert.equal(result.event.execution.runId, "run-1");
    await assert.rejects(
      abandon(environment.stateDirectory, { expectedRunId: "run-1" }),
      /already abandoned/u
    );
    assert.equal(
      JSON.parse(await readFile(path, "utf8")).events.filter(
        (event) => event.type === "operator-abandoned"
      ).length,
      1
    );
  }));

test("the abandon command refuses a manually supplied ambiguous engine identity", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const state = JSON.parse(await readFile(path, "utf8"));
    state.diagnosticsRunIds = ["run-1"];
    state.events.push({ type: "diagnostics-linked", runId: "run-2" });
    const raw = JSON.stringify(state);
    await writeFile(path, raw);
    const errors = [];
    const original = console.error;
    console.error = (line) => errors.push(line);
    try {
      assert.equal(
        await main([
          "abandon",
          "--state-dir",
          environment.stateDirectory,
          "--task-id",
          task.id,
          "--reason",
          "stranded",
          "--attest-stopped",
          "--expected-digest",
          contentDigest(raw),
          "--expected-run-id",
          "run-1",
        ]),
        1
      );
    } finally {
      console.error = original;
    }
    assert.match(errors.join("\n"), /execution identity is ambiguous/u);
    assert.equal(await readFile(path, "utf8"), raw);
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
  }));

test("a failed atomic save reports failure, keeps the prior record, and releases the lease", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    await assert.rejects(
      abandon(environment.stateDirectory, {
        save: async () => {
          throw new Error("disk full");
        },
      }),
      /disk full/u
    );
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(await exists(lockPathOf(environment.stateDirectory)), false);
    await abandon(environment.stateDirectory);
    assert.equal(JSON.parse(await readFile(path, "utf8")).status, "failed");
  }));

test("any existing lease refuses promptly and is left untouched", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const before = await readFile(path, "utf8");
    const lock = lockPathOf(environment.stateDirectory);
    for (const contents of [
      "not json",
      JSON.stringify({ taskId: "old-task", pid: 999999, token: "retained" }),
      JSON.stringify({ taskId: task.id, pid: 999999, token: "its-own" }),
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(lock, contents);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        abandon(environment.stateDirectory),
        /single-active-task lease/u
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(lock, "utf8"), contents);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      assert.equal(await readFile(path, "utf8"), before);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await rm(lock);
    }
  }));

test("abandonment through the command line uses no runner, writer, GitHub or model", () =>
  withEnvironment(async (environment) => {
    const { path } = await strandedRunningRun(environment);
    const raw = await readFile(path, "utf8");
    const forbidden = (name) => () => assert.fail(`${name} must not be used`);
    const output = [];
    const log = console.log;
    console.log = (line) => output.push(line);
    try {
      assert.equal(
        await main(
          [
            "abandon",
            "--state-dir",
            environment.stateDirectory,
            "--task-id",
            task.id,
            "--reason",
            "stranded",
            "--evidence",
            "notes",
            "--attest-stopped",
            "--expected-digest",
            contentDigest(raw),
          ],
          {
            createWriters: forbidden("writers"),
            createPhaseRunner: forbidden("phase runner"),
            createExploreGithub: forbidden("GitHub"),
            fetchIssue: forbidden("issue fetch"),
          }
        ),
        0
      );
    } finally {
      console.log = log;
    }
    const printed = JSON.parse(output.join("\n"));
    assert.equal(printed.outcome, "failed");
    assert.equal(printed.event.type, "operator-abandoned");
    assert.equal(JSON.parse(await readFile(path, "utf8")).status, "failed");
    // Missing flags are a refusal, not a partial abandonment.
    const errors = [];
    const error = console.error;
    console.error = (line) => errors.push(line);
    try {
      assert.equal(await main(["abandon", "--task-id", task.id]), 1);
      assert.equal(await main(["abandon", "--bogus"]), 2);
    } finally {
      console.error = error;
    }
    assert.match(errors[0], /Abandonment not recorded: .*requires/u);
    assert.match(errors[1], /^Usage: .*abandon/u);
  }));

test("recovery refuses an abandoned run before its repository is reopened or any phase runs, while an ordinary one still recovers", () =>
  withEnvironment(async (environment) => {
    const { stateDirectory, startingCommit } = environment;
    const { path } = await strandedRunningRun(environment);
    const resume = (extra) =>
      runTask(
        { ...task, input: { head: startingCommit } },
        {
          async run(phase, context) {
            calls.push(phase);
            if (phase === "checks") return { result: "passed" };
            return { result: "approved", reviewedHead: context.currentHead };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          resumeChecks: true,
          hookGate,
          reopenRunRepository(saved) {
            reopened.push(saved);
            return saved;
          },
          ...extra,
        }
      );
    const calls = [];
    const reopened = [];
    // Control: the same stranded record recovers when nobody abandoned it.
    const stranded = await readFile(path, "utf8");
    assert.equal((await resume()).status, "human-review");
    assert.deepEqual(calls, ["checks", "review"]);
    assert.equal(reopened.length, 1);

    await writeFile(path, stranded);
    calls.length = 0;
    reopened.length = 0;
    await abandon(stateDirectory);
    const abandoned = await readFile(path, "utf8");
    // Independent running/failed recovery: the abandoned record is `failed` with its implementation result.
    await assert.rejects(resume(), /abandoned by the operator/u);
    assert.deepEqual([calls, reopened], [[], []]);
    assert.equal(await readFile(path, "utf8"), abandoned);
    assert.equal(await exists(lockPathOf(stateDirectory)), false);
  }));

test("recovery refuses an abandoned terminal checks-failed run before reopening anything", () =>
  withEnvironment(async (environment) => {
    const { stateDirectory, startingCommit } = environment;
    const path = await savedChecksFailedRun(environment);
    const resume = () =>
      runTask(
        { ...task, input: { head: startingCommit } },
        { run: async () => assert.fail("no phase may run") },
        stateDirectory,
        {
          coordinatorIdentity,
          resumeChecks: true,
          hookGate,
          reopenRunRepository() {
            assert.fail("the repository must not be reopened");
          },
        }
      );
    const saved = await readFile(path, "utf8");
    await abandon(stateDirectory);
    const after = JSON.parse(await readFile(path, "utf8"));
    assert.equal(after.status, "checks-failed");
    assert.deepEqual(after.findings, JSON.parse(saved).findings);
    await assert.rejects(resume(), /abandoned by the operator/u);
    assert.equal(
      await readFile(path, "utf8"),
      JSON.stringify(after, null, 2) + "\n"
    );
  }));

test("the recovery classifier reports an abandoned attempt ineligible in every saved shape", () => {
  const abandonedEvent = { type: "operator-abandoned" };
  const report = { implementationReport: { result: "done" } };
  for (const status of ["running", "failed", "checks-failed", "human-review"]) {
    const ordinary = {
      status,
      runRepository: { status: "initialized" },
      ...report,
    };
    const abandoned = {
      ...ordinary,
      events: [{ type: "retry" }, abandonedEvent],
    };
    const verdict = classifyRecovery(abandoned);
    assert.equal(verdict.interrupted, false, status);
    assert.match(verdict.unrecoverable, /abandoned by the operator/u, status);
  }
  // Non-abandoned classification is unchanged.
  assert.deepEqual(
    classifyRecovery({
      status: "running",
      runRepository: { status: "initialized" },
      ...report,
      events: [{ type: "retry" }],
    }),
    { interrupted: true, unrecoverable: undefined }
  );
});

// An Explore record as a crash would strand it, saved before any termination was decided.
async function strandedExplore(t) {
  const f = await exploreFixture(t);
  let snapshot;
  const stateDirectory = join(f.args[2], "state");
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      const name = (await readdir(stateDirectory)).find((item) =>
        /^explore-.*\.json$/u.test(item)
      );
      snapshot = {
        name,
        text: await readFile(join(stateDirectory, name), "utf8"),
      };
      throw new Error("simulated crash");
    },
  });
  assert.equal(await main(f.args, f.dependencies), 1);
  const taskId = snapshot.name.slice(0, -5);
  const path = join(stateDirectory, snapshot.name);
  const finished = JSON.parse(await readFile(path, "utf8"));
  assert.equal(JSON.parse(snapshot.text).terminationReason, null);
  await writeFile(path, snapshot.text);
  return { f, stateDirectory, taskId, path, finished };
}

const abandonExplore = async ({ stateDirectory, taskId, path }, extra = {}) =>
  abandonExecution({
    stateDirectory,
    ...operatorInput(await readFile(path, "utf8"), {
      taskId,
      expectedRunId: taskId,
    }),
    ...extra,
  });

test("a stranded Explore run with no termination becomes interrupted and keeps its investigation facts", async (t) => {
  const stranded = await strandedExplore(t);
  const before = JSON.parse(await readFile(stranded.path, "utf8"));
  const result = await abandonExplore(stranded, {
    now: () => new Date("2026-11-15T12:00:00Z"),
  });
  const after = JSON.parse(await readFile(stranded.path, "utf8"));
  assert.equal(after.terminationReason, "interrupted");
  assert.equal(after.endedAt, "2026-11-15T12:00:00.000Z");
  const { events, endedAt: _endedAt, terminationReason: _t, ...rest } = after;
  const {
    events: _e,
    endedAt: _a,
    terminationReason: _b,
    ...restBefore
  } = before;
  assert.deepEqual(rest, restBefore);
  // The accepted execution's activity attempt is kept as history; the abandonment is appended after it.
  assert.deepEqual(
    events.map((event) => event.type),
    ["activity-attempt-started", "operator-abandoned"]
  );
  assert.deepEqual(events.at(-1), result.event);
  assert.equal(events[1].execution.kind, "explore");
  assert.equal(events[1].execution.runId, stranded.taskId);
  assert.equal(events[1].prior.outcome, null);
  assert.equal(after.finalEndedAt, undefined);
  assert.equal(after.publication.status, "not-published");
  assert.equal(after.history.length, before.history.length);
  assert.equal(await exists(lockPathOf(stranded.stateDirectory)), false);
  assert.equal(await exists(after.runRepository.repositoryPath), true);
});

test("every existing non-null Explore termination stays unchanged, with its errors, report and publication facts", async (t) => {
  const stranded = await strandedExplore(t);
  const base = JSON.parse(await readFile(stranded.path, "utf8"));
  for (const terminationReason of [
    "normal",
    "deadline",
    "interrupted",
    "context-loading-failure",
    "repository-initialization-failure",
    "execution-failure",
  ]) {
    const saved = {
      ...base,
      terminationReason,
      investigationOutcome: "complete",
      error: `${terminationReason} error`,
      cleanupError: "Error: cleanup failed",
      repositoryError: "Cannot record retained run head",
      report: "<!-- software-factory-explore -->\nreport",
      publication: { status: "failed", attempts: 1, error: "GitHub down" },
      history: [{ phase: "exploration", result: { result: "complete" } }],
    };
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await writeFile(stranded.path, JSON.stringify(saved));
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await abandonExplore(stranded);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const after = JSON.parse(await readFile(stranded.path, "utf8"));
    assert.equal(after.terminationReason, terminationReason);
    assert.deepEqual(
      withoutEvents({ ...after, endedAt: undefined }),
      withoutEvents({ ...saved, endedAt: undefined }),
      terminationReason
    );
    assert.equal(typeof after.endedAt, "string");
    const event = after.events.at(-1);
    assert.equal(event.prior.outcome, terminationReason);
    assert.equal(event.prior.error, `${terminationReason} error`);
    assert.equal(event.prior.cleanupError, "Error: cleanup failed");
    assert.equal(event.prior.publicationStatus, "failed");
  }
});

test("Explore abandonment refuses on any lease and on a changed record, and a failed save keeps the prior record", async (t) => {
  const stranded = await strandedExplore(t);
  const before = await readFile(stranded.path, "utf8");
  const lock = lockPathOf(stranded.stateDirectory);
  await writeFile(lock, "garbage");
  await assert.rejects(abandonExplore(stranded), /single-active-task lease/u);
  assert.equal(await readFile(lock, "utf8"), "garbage");
  await rm(lock);
  await assert.rejects(
    abandonExplore(stranded, { expectedDigest: "1".repeat(64) }),
    /changed since it was inspected/u
  );
  await assert.rejects(
    abandonExplore(stranded, { expectedRunId: "explore-other" }),
    /supply it as --expected-run-id/u
  );
  await assert.rejects(
    abandonExplore(stranded, {
      save: async () => {
        throw new Error("disk full");
      },
    }),
    /disk full/u
  );
  assert.equal(await readFile(stranded.path, "utf8"), before);
  assert.equal(await exists(lock), false);
});

test("an Explore record that already carries an end time keeps it: the abandonment never overwrites it", async (t) => {
  const stranded = await strandedExplore(t);
  const base = JSON.parse(await readFile(stranded.path, "utf8"));
  const earlier = "2026-01-01T00:00:00.000Z";
  await writeFile(
    stranded.path,
    JSON.stringify({
      ...base,
      terminationReason: "interrupted",
      endedAt: earlier,
    })
  );
  await abandonExplore(stranded, {
    now: () => new Date("2026-11-15T12:00:00Z"),
  });
  const after = JSON.parse(await readFile(stranded.path, "utf8"));
  assert.equal(after.endedAt, earlier);
  assert.equal(after.events.at(-1).at, "2026-11-15T12:00:00.000Z");
});

for (const [name, change] of [
  ["a run identity that is not the task", { runId: "explore-another-run" }],
  ["a run identity that is missing", { runId: undefined }],
  ["a termination that is neither null nor text", { terminationReason: 7 }],
])
  test(`Explore abandonment refuses a record with ${name}, changing nothing`, async (t) => {
    const stranded = await strandedExplore(t);
    const base = JSON.parse(await readFile(stranded.path, "utf8"));
    await writeFile(stranded.path, JSON.stringify({ ...base, ...change }));
    const before = await readFile(stranded.path, "utf8");
    await assert.rejects(
      abandonExecution({
        stateDirectory: stranded.stateDirectory,
        ...operatorInput(before, {
          taskId: stranded.taskId,
          expectedRunId: stranded.taskId,
        }),
      }),
      /unrecognized run identity or termination/u
    );
    assert.equal(await readFile(stranded.path, "utf8"), before);
    assert.equal(await exists(lockPathOf(stranded.stateDirectory)), false);
  });

for (const [name, args] of [
  [
    "a flag followed by another flag instead of its value",
    ["--task-id", "t", "--reason", "--attest-stopped"],
  ],
  ["a flag with no value at all", ["--task-id"]],
  ["a repeated flag", ["--task-id", "a", "--task-id", "b"]],
  ["an unknown argument", ["--surprise"]],
])
  test(`the abandon command rejects ${name} with usage and no work`, async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    assert.equal(await runAbandonCommand(args), 2);
    assert.match(errors.mock.calls[0].arguments[0], /Usage: .* abandon /u);
  });

test("a retained Explore report can still be published after abandonment without restarting investigation", async (t) => {
  const f = await exploreFixture(t);
  f.github.createComment = async () => {
    throw new Error("GitHub unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  assert.equal(saved.publication.status, "failed");
  const stateDirectory = join(f.args[2], "state");
  const path = join(stateDirectory, `${saved.runId}.json`);
  await abandonExecution({
    stateDirectory,
    ...operatorInput(await readFile(path, "utf8"), {
      taskId: saved.runId,
      expectedRunId: saved.runId,
    }),
  });
  const abandoned = JSON.parse(await readFile(path, "utf8"));
  assert.equal(abandoned.terminationReason, saved.terminationReason);
  const posted = [];
  f.github.createComment = async (_issue, body) => {
    posted.push(body);
    return { id: 501, body };
  };
  const publish = [
    "explore",
    "publish",
    "--repo",
    f.args[2],
    "--issue",
    "9",
    "--run-id",
    saved.runId,
    "--state-dir",
    stateDirectory,
  ];
  assert.equal(
    await main(publish, {
      ...f.dependencies,
      createPhaseRunner: () => assert.fail("investigation must not restart"),
    }),
    // The saved normal termination is unchanged, so ordinary publication semantics (exit 0 once published) hold.
    0
  );
  const republished = JSON.parse(await readFile(path, "utf8"));
  assert.equal(posted.length, 1);
  assert.equal(republished.publication.status, "published");
  assert.equal(republished.terminationReason, abandoned.terminationReason);
  assert.equal(republished.endedAt, abandoned.endedAt);
  assert.equal(
    republished.events.filter((event) => event.type === "operator-abandoned")
      .length,
    1
  );
});

test("status shows the operator decision beside the preserved outcome, stays read-only, and offers the digest to attest", () =>
  withEnvironment(async (environment) => {
    const { stateDirectory } = environment;
    const { path } = await strandedRunningRun(environment);
    const status = async (...extra) => {
      const lines = [];
      const log = console.log;
      console.log = (line) => lines.push(line);
      try {
        await main(
          [
            "status",
            "--state-dir",
            stateDirectory,
            "--task-id",
            task.id,
            ...extra,
          ],
          { observeProcess: () => ({ exists: false }) }
        );
      } finally {
        console.log = log;
      }
      return lines.join("\n");
    };
    const before = JSON.parse(await status("--json")).tasks[0];
    assert.equal(before.operatorAbandonment, null);
    assert.equal(
      before.contentDigest,
      contentDigest(await readFile(path, "utf8"))
    );
    await abandon(stateDirectory);
    const saved = await readFile(path, "utf8");
    const json = JSON.parse(await status("--json")).tasks[0];
    assert.equal(json.saved.outcome, "failed");
    assert.equal(
      json.operatorAbandonment.reason,
      "coordinator crashed; inspected and stopped"
    );
    assert.equal(json.operatorAbandonment.priorOutcome, "running");
    assert.equal(json.operatorAbandonment.priorPhase, "review");
    assert.equal(
      json.operatorAbandonment.evidence,
      "operator-notes/2026-11-15"
    );
    assert.match(json.operatorAbandonment.limitation, /does not prove/u);
    assert.equal(json.contentDigest, contentDigest(saved));
    const human = await status();
    assert.match(human, /Operator abandoned this execution/u);
    assert.match(human, /prior outcome running/u);
    assert.match(human, /not proof that processes or cleanup stopped/u);
    assert.equal(await readFile(path, "utf8"), saved);
    assert.equal(await exists(lockPathOf(stateDirectory)), false);
  }));
