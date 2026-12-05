import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readFile,
  stat,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { retryProblem } from "./retry.mjs";
import { archiveEndedRecord, archiveRetryCandidate } from "./retry-archive.mjs";
const id = "123e4567-e89b-12d3-a456-426614174000";
function record(status = "checks-failed", extra = {}) {
  return {
    taskId: "sample-task",
    status,
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    startingCommit: "a".repeat(40),
    currentHead: "a".repeat(40),
    request: { title: "Title", request: "Request", comments: [] },
    diagnosticsRunIds: [id],
    events: [{ type: "diagnostics-linked", runId: id }],
    history: [],
    ...extra,
  };
}

const setupFailure = {
  command: "npm ci",
  exitCode: 1,
  timedOut: false,
  output: "",
  commit: "a".repeat(40),
};

test("retry eligibility accepts the three documented bases", () => {
  const cases = [
    [record("needs-human", { reasonKind: "question" }), "question"],
    [
      record("checks-failed", {
        checkAttempts: [{ attribution: [{ attribution: "pre-existing" }] }],
      }),
      "pre-existing",
    ],
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure,
      }),
      "setup",
    ],
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure: {
          ...setupFailure,
          exitCode: null,
          timedOut: true,
          timeoutMs: 50,
        },
      }),
      "setup",
    ],
  ];
  for (const [state, basis] of cases)
    assert.deepEqual(
      retryProblem(state, {
        task: { input: { head: "b".repeat(40), comments: ["new"] } },
      }),
      { basis }
    );
});
test("retry eligibility refuses unsafe and unsupported saved states with stable codes", () => {
  const cases = [
    [record("running"), "running"],
    [record("human-review"), "human-review"],
    [
      record("checks-failed", {
        events: [...record().events, { type: "publication-started" }],
      }),
      "not-retryable",
    ],
    [
      record("checks-failed", {
        events: [...record().events, { type: "operator-abandoned" }],
      }),
      "abandoned",
    ],
    [
      record("checks-failed", { cleanupError: "unknown" }),
      "cleanup-unconfirmed",
    ],
    ...["introduced", "unknown"].map((attribution) => [
      record("checks-failed", {
        checkAttempts: [{ attribution: [{ attribution }] }],
      }),
      "not-retryable",
    ]),
    [
      record("checks-failed", {
        checkAttempts: [
          {
            attribution: [
              { attribution: "pre-existing" },
              { attribution: "unknown" },
            ],
          },
        ],
      }),
      "not-retryable",
    ],
    // A reviewer's invalid PR text is refused for reaching review: retry-reason-kinds.test.ts.
    ...["correction-exhausted", "invalid-result"].map((reasonKind) => [
      record("needs-human", { reasonKind }),
      "not-retryable",
    ]),
    [record("failed"), "not-retryable"],
    ...["final-checks", "publication-recovery-checks"].map((failedStage) => [
      record("checks-failed", { failedStage }),
      "not-retryable",
    ]),
    [
      record("checks-failed", { runRepository: undefined }),
      "unavailable-record",
    ],
    [
      record("checks-failed", { sourceAssociation: undefined }),
      "unavailable-record",
    ],
    [
      record("needs-human", { reasonKind: "question", sourceAssociation: {} }),
      "unavailable-record",
    ],
    [
      record("needs-human", {
        reasonKind: "question",
        events: [...record().events, null],
      }),
      "unavailable-record",
    ],
    [record("checks-failed", { kind: "explore" }), "unavailable-record"],
    [
      record("checks-failed", { diagnosticsRunIds: [], events: [] }),
      "unavailable-record",
    ],
    [
      record("checks-failed", {
        diagnosticsRunIds: ["bad"],
        events: [{ type: "diagnostics-linked", runId: "bad" }],
      }),
      "unavailable-record",
    ],
    [record("published"), "published"],
  ];
  for (const [state, refusal] of cases)
    assert.equal(retryProblem(state).refusal, refusal);
});

test("archive preserves exact bytes, private mode and is idempotent", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "retry-archive-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = `${JSON.stringify(record("needs-human", { reasonKind: "question" }), null, 2)}\n`;
  const first = await archiveEndedRecord({
    stateDirectory: directory,
    taskId: "sample-task",
    text,
  });
  assert.deepEqual(
    await archiveEndedRecord({
      stateDirectory: directory,
      taskId: "sample-task",
      text,
    }),
    first
  );
  assert.equal(
    await readFile(join(directory, first.archivePath), "utf8"),
    text
  );
  assert.equal(
    (await stat(join(directory, first.archivePath))).mode & 0o777,
    0o600
  );
  assert.equal(
    (await stat(join(directory, "archive", "sample-task"))).mode & 0o777,
    0o700
  );
  await assert.rejects(
    archiveEndedRecord({
      stateDirectory: directory,
      taskId: "sample-task",
      text: text.replace("question", "other"),
    }),
    /different content/
  );
  assert.equal(
    await readFile(join(directory, first.archivePath), "utf8"),
    text
  );
});

test("archive replay refuses a regular file with unsafe permissions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "retry-archive-mode-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = JSON.stringify(record());
  const archive = () =>
    archiveEndedRecord({
      stateDirectory: directory,
      taskId: "sample-task",
      text,
    });
  const { archivePath } = await archive();
  const path = join(directory, archivePath);
  await chmod(path, 0o640);
  await assert.rejects(archive(), /private regular file/);
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  assert.equal(await readFile(path, "utf8"), text);
});

test("retry refuses malformed setup evidence", () => {
  for (const malformed of [
    true,
    [],
    {},
    { ...setupFailure, command: " " },
    { ...setupFailure, exitCode: 0 },
    { ...setupFailure, timedOut: true, timeoutMs: 50 },
    { ...setupFailure, timedOut: true, exitCode: null },
    { ...setupFailure, output: null },
    { ...setupFailure, commit: undefined },
    { ...setupFailure, commit: "b".repeat(40) },
  ]) {
    assert.equal(
      retryProblem(
        record("checks-failed", {
          failedStage: "setup",
          setupFailure: malformed,
        })
      ).refusal,
      "not-retryable"
    );
  }
});
test("retry rejects IDs from the live history and from earlier archived runs", async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "retry-archive-ids-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const archivedId = "123e4567-e89b-12d3-a456-426614174001";
  const archivedDiagnosticId = "123e4567-e89b-12d3-a456-426614174002";
  const liveEventId = "123e4567-e89b-12d3-a456-426614174003";
  const archived = record("needs-human", {
    reasonKind: "question",
    diagnosticsRunIds: [archivedDiagnosticId, archivedId],
    events: [archivedDiagnosticId, archivedId].map((runId) => ({
      type: "diagnostics-linked",
      runId,
    })),
  });
  const { archivePath } = await archiveEndedRecord({
    stateDirectory,
    taskId: archived.taskId,
    text: JSON.stringify(archived),
  });
  const live = record("needs-human", {
    reasonKind: "question",
    events: [
      { type: "diagnostics-linked", runId: liveEventId },
      ...record().events,
    ],
  });
  const statePath = join(stateDirectory, `${live.taskId}.json`);
  const bytes = JSON.stringify(live);
  await writeFile(statePath, bytes, { mode: 0o600 });
  await Promise.all(
    [archivedId, archivedDiagnosticId, liveEventId].map(async (runId) => {
      await assert.rejects(
        archiveRetryCandidate({
          statePath,
          stateDirectory,
          taskId: live.taskId,
          diagnosticsRunId: runId.toUpperCase(),
          task: { input: { head: "b".repeat(40), comments: ["new"] } },
        }),
        /distinct diagnostics run id/
      );
    })
  );
  assert.equal(await readFile(statePath, "utf8"), bytes);
  assert.equal(
    await readFile(join(stateDirectory, archivePath), "utf8"),
    JSON.stringify(archived)
  );
  await assert.rejects(
    stat(join(stateDirectory, "archive", live.taskId, `${id}.json`)),
    { code: "ENOENT" }
  );
});
