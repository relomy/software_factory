import assert from "node:assert/strict";
import test from "node:test";
import { classifyRecovery } from "./recovery-classification.ts";
import type { RecoveryState } from "./recovery-classification.ts";

test("classifyRecovery names every saved-run recovery classification", () => {
  const initialization = "its initialization did not complete";
  const noResult =
    "the implementation result was never recorded (any work stays in the repository)";
  const sourceChange = "an unexpected source-git change ended the run";
  const diff = { path: "/evidence", lines: 5 };
  const saved = (
    status: string,
    repository: "initialized" | "initializing" | undefined,
    extra: RecoveryState = {},
  ): RecoveryState => ({
    status,
    runRepository: repository && { status: repository },
    ...extra,
  });
  const report = { implementationReport: { result: "done" } };
  const cases: Array<[string, RecoveryState, boolean?, string?]> = [
    ["running, complete", saved("running", "initialized", report), true],
    ["failed, complete", saved("failed", "initialized", report), true],
    [
      "running, initializing",
      saved("running", "initializing", report),
      false,
      initialization,
    ],
    [
      "failed, initializing",
      saved("failed", "initializing", report),
      false,
      initialization,
    ],
    ["running, no result", saved("running", "initialized"), false, noResult],
    ["failed, no result", saved("failed", "initialized"), false, noResult],
    [
      "failed, source change",
      saved("failed", "initialized", { ...report, sourceGitDiff: diff }),
      false,
      sourceChange,
    ],
    [
      "running, source change",
      saved("running", "initialized", { ...report, sourceGitDiff: diff }),
      false,
      sourceChange,
    ],
    [
      "initializing outranks no result and source change",
      saved("running", "initializing", { sourceGitDiff: diff }),
      false,
      initialization,
    ],
    [
      "no result outranks source change",
      saved("running", "initialized", { sourceGitDiff: diff }),
      false,
      noResult,
    ],
    ["checks-failed is not mid-run", saved("checks-failed", "initialized")],
    ["approved is not mid-run", saved("approved", "initialized", report)],
    ["legacy running run", saved("running", undefined, report)],
    ["legacy failed run", saved("failed", undefined, report)],
  ];
  for (const [name, state, interrupted = false, unrecoverable] of cases)
    assert.deepEqual(
      classifyRecovery(state),
      { interrupted, unrecoverable },
      name,
    );
});
