import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import type { RunTaskInput, RunTaskOptions } from "./run-task-types.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import type { SavedRun } from "./saved-run-validation.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

// One assertion per `finish(..., "needs-human")` call in the engine: the ended state carries the reason
// kind. Calls that need a published pull request (final checks, reviewer question, invalid PR text) are
// asserted in final-review-checks.test.ts, final-review.test.ts and final-review-pr-text.test.ts next to their
// existing scenarios.

const task: RunTaskInput = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: { head: "1".repeat(40) },
};
const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const implemented = (head: string) => ({
  result: "implemented",
  head,
  prTitle: "feat: update behavior",
  prSummary: "Change\n\n```text\nsave\n```",
  prEvidence: "Before and after",
  prMergeDanger: "Door and scope",
});

// The saved run's `hookBypass` has no `evidence` in its type, which the report requires; every run here has it.
const isReportable = (state: SavedRun): state is SavedRun & RunReportState =>
  !isRecord(state.hookBypass) || Array.isArray(state.hookBypass.evidence);

function reportOf(state: SavedRun) {
  assert.ok(isReportable(state));
  return buildRunReport(state);
}

interface PhaseContext {
  currentHead?: string;
}

type Script = (phase: string, context: PhaseContext) => unknown;

async function endedState(script: Script, options: RunTaskOptions = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-reason-kind-"));
  try {
    return await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          const outcome = await script(phase, context);
          if (outcome) return outcome;

          if (phase === "implementation") return implemented("3".repeat(40));
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      stateDirectory,
      { coordinatorIdentity, ...options },
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const question = { result: "question", questions: ["Which one?"] };

test("an implementation question ends needs-human with reason kind question", async () => {
  const state = await endedState((phase: string) =>
    phase === "implementation" ? question : undefined,
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "question");
});

// Checks pass or fail. A checks runner that returns a question is refused like any malformed runner result: the run
// ends failed, never needs-human.
test("a checks runner that returns a question is refused as malformed, and the run ends failed", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-reason-kind-"));
  try {
    await assert.rejects(
      runTask(
        task,
        {
          async run(phase: string) {
            if (phase === "implementation") return implemented("3".repeat(40));
            return question;
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      { message: "Unsupported checks result: question" },
    );
    const saved = readJson(
      await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
    );
    assert.ok(isRecord(saved));
    assert.equal(saved.status, "failed");
    assert.equal(saved.failedPhase, "checks");
    assert.equal(saved.reasonKind, undefined);
    assert.equal(saved.questions, undefined);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a correction question ends needs-human with reason kind question", async () => {
  const state = await endedState(
    (phase: string) => (phase === "correction" ? question : undefined),
    {
      hookGate: async () => ({
        detected: true,
        evidence: ["rejected"],
        hookChanges: [],
      }),
    },
  );
  assert.equal(state.status, "needs-human");
  assert.deepEqual(state.questions, ["Which one?"]);
  assert.equal(state.reasonKind, "question");
});

test("a correction question keeps its blocker as context, and the report shows it", async () => {
  const blocker = "Two formats are documented.";
  const state = await endedState(
    (phase: string) =>
      phase === "correction" ? { ...question, blocker } : undefined,
    {
      hookGate: async () => ({
        detected: true,
        evidence: ["rejected"],
        hookChanges: [],
      }),
    },
  );
  assert.equal(state.reasonKind, "question");
  assert.equal(state.blocker, blocker);
  assert.match(reportOf(state), /Blocker: Two formats are documented\./);
});

test("a correction question without a blocker of its own saves blocker null and does not show the implementation's", async () => {
  const state = await endedState(
    (phase: string) => {
      if (phase === "implementation")
        return {
          ...implemented("3".repeat(40)),
          blocker: "Old implementation blocker.",
        };
      return phase === "correction" ? question : undefined;
    },
    {
      hookGate: async () => ({
        detected: true,
        evidence: ["rejected"],
        hookChanges: [],
      }),
    },
  );
  assert.equal(state.reasonKind, "question");
  assert.ok(isRecord(state.implementationReport));
  assert.equal(
    state.implementationReport.blocker,
    "Old implementation blocker.",
  );
  assert.ok(Object.hasOwn(state, "blocker"));
  assert.equal(state.blocker, null);
  assert.doesNotMatch(reportOf(state), /Old implementation blocker/);
});

const blocked = {
  result: "blocked",
  blocker: "The pre-commit hook rejects two test files over max-lines.",
};

test("a blocked implementation ends needs-human with reason kind blocked and keeps its blocker", async () => {
  const state = await endedState((phase: string) =>
    phase === "implementation" ? blocked : undefined,
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "blocked");
  assert.equal(state.blocker, blocked.blocker);
  assert.equal(state.questions, undefined);
});

test("a blocked correction ends needs-human with reason kind blocked and keeps its blocker", async () => {
  const state = await endedState(
    (phase: string) => (phase === "correction" ? blocked : undefined),
    {
      hookGate: async () => ({
        detected: true,
        evidence: ["rejected"],
        hookChanges: [],
      }),
    },
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "blocked");
  assert.equal(state.blocker, blocked.blocker);
});

// Correction runs here because the hook gate found a bypass, so the ended state records it. The report explains the
// bypass and then why correction stopped.
test("the report of a correction that stopped for a human after a hook bypass shows the blocker or the questions", async () => {
  const hookGate = async () => ({
    detected: true,
    evidence: ["rejected"],
    hookChanges: [],
  });
  const blockedReport = reportOf(
    await endedState(
      (phase: string) => (phase === "correction" ? blocked : undefined),
      {
        hookGate,
      },
    ),
  );
  assert.match(blockedReport, /a hook bypass was detected/);
  assert.match(
    blockedReport,
    /This run stopped on a blocker it could not resolve: The pre-commit hook rejects two test files over max-lines\./,
  );
  assert.doesNotMatch(blockedReport, /product question/);

  const questionReport = reportOf(
    await endedState(
      (phase: string) => (phase === "correction" ? question : undefined),
      { hookGate },
    ),
  );
  assert.match(questionReport, /a hook bypass was detected/);
  assert.match(questionReport, /stopped on a product question/);
  assert.match(questionReport, /Questions:\n- Which one\?/);
});

test("a review question without a pull request ends needs-human with reason kind question", async () => {
  const state = await endedState((phase: string, context: PhaseContext) =>
    phase === "review"
      ? { ...question, reviewedHead: context.currentHead }
      : undefined,
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "question");
});

test("a review question saves blocker null, so the report does not show the implementation's blocker", async () => {
  const state = await endedState((phase: string, context: PhaseContext) => {
    if (phase === "implementation")
      return {
        ...implemented("3".repeat(40)),
        blocker: "Old implementation blocker.",
      };
    return phase === "review"
      ? { ...question, reviewedHead: context.currentHead }
      : undefined;
  });
  assert.equal(state.reasonKind, "question");
  assert.ok(Object.hasOwn(state, "blocker"));
  assert.equal(state.blocker, null);
  const report = reportOf(state);
  assert.match(report, /stopped on a product question/);
  assert.doesNotMatch(report, /Old implementation blocker/);
});

test("a hook bypass that correction cannot fix ends needs-human with reason kind correction-exhausted", async () => {
  let corrections = 0;
  const state = await endedState(
    (phase: string) =>
      phase === "correction"
        ? implemented(String(3 + ++corrections).repeat(40))
        : undefined,
    {
      hookGate: async () => ({
        detected: true,
        evidence: ["rejected"],
        hookChanges: [],
      }),
    },
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "correction-exhausted");
});

test("a run that is not a needs-human end carries no reason kind", async () => {
  const state = await endedState(() => undefined);
  assert.equal(state.status, "human-review");
  assert.equal(state.reasonKind, undefined);
});
