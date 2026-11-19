import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { retryProblem, archiveEndedRecord } from "./retry.mjs";

const id = "123e4567-e89b-12d3-a456-426614174000";
function record(status = "checks-failed", extra = {}) {
  return {
    taskId: "sample-task",
    status,
    sourceAssociation: { repo: "owner/repo", issue: 1 },
    runRepository: { status: "initialized" },
    startingCommit: "a".repeat(40),
    currentHead: "a".repeat(40),
    diagnosticsRunIds: [id],
    events: [{ type: "diagnostics-linked", runId: id }],
    history: [],
    ...extra,
  };
}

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
        setupFailure: {},
        history: [],
      }),
      "setup",
    ],
  ];
  for (const [state, basis] of cases)
    assert.deepEqual(retryProblem(state), { basis });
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
    ...["correction-exhausted", "invalid-pr-text", "invalid-result"].map(
      (reasonKind) => [record("needs-human", { reasonKind }), "not-retryable"]
    ),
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
    [
      record("checks-failed", {
        failedStage: "setup",
        setupFailure: {},
        startingCommit: undefined,
        currentHead: undefined,
      }),
      "not-retryable",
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

test("an interrupted write never publishes a partial archive", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "retry-archive-interrupted-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const finalPath = join(directory, "archive", "sample-task", `${id}.json`);
  const text = JSON.stringify(record());
  const writeFile = fs.promises.writeFile;
  const mock = t.mock.method(
    fs.promises,
    "writeFile",
    async (path, bytes, options) => {
      await writeFile(path, bytes.slice(0, 10), options);
      await assert.rejects(stat(finalPath), { code: "ENOENT" });
      throw new Error("interrupted write");
    }
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      archiveEndedRecord({
        stateDirectory: directory,
        taskId: "sample-task",
        text,
      }),
      /interrupted write/
    );
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(stat(finalPath), { code: "ENOENT" });
  await archiveEndedRecord({
    stateDirectory: directory,
    taskId: "sample-task",
    text,
  });
  assert.equal(await readFile(finalPath, "utf8"), text);
});
