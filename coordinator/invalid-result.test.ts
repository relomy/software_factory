import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import { InvalidResultError } from "./invalid-result-error.ts";
import type { InvalidResultTurn } from "./invalid-result-error.ts";
import type { RunTaskInput } from "./run-task-types.ts";
import type { EndedRecord } from "./cli-output.ts";
import type { RunReportState } from "./report.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { describeEndedRun } from "./cli-output.ts";
import { buildRunReport } from "./report.ts";

// The engine seam of #107: a fake runner throws the runner's typed error, and the run's ended state is read back.

const task: RunTaskInput & { input: { head: string } } = {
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
const modelHead = "3".repeat(40);
const RAW =
  '{"result":"implemented","summary":"Trusted?","head":"f"}</summary>';
const PARSE_ERROR =
  "Unexpected non-whitespace character after JSON at position 3015";

// What the runner throws for a result still invalid after the resume. `head` is git's, absent when it did not move.
function invalidResult(phase: string, head: string | undefined) {
  const error = new InvalidResultError({
    phase,
    turns: [1, 2].map((turn) => ({
      kind: "invalid",
      error: PARSE_ERROR,
      blocks: [RAW],
      evidence: {
        path: `evidence/pilot-task/${phase}-attempt-001-${turn}.json`,
        absolutePath: `/state/evidence/pilot-task/${phase}-attempt-001-${turn}.json`,
      },
    })),
    head,
    commits: head ? [{ sha: head }] : [],
    message: `agent result did not contain valid JSON: ${PARSE_ERROR}`,
  });
  // The runner records the moved head as the phase's model work, as it does for any failure after the model ran.
  return head ? Object.assign(error, { modelWork: { head } }) : error;
}

type ReportEntry = NonNullable<RunReportState["history"]>[number];
type EndedEntry = NonNullable<EndedRecord["history"]>[number];

// A history entry as the file holds it: what the report and the summary read, and the invalid-result fields.
type SavedEntry = Omit<ReportEntry, "invalidResult"> &
  Omit<EndedEntry, "evidence" | "invalidResult"> & {
    modelWork?: { head?: string };
    invalidResult: {
      kind: string;
      error: string;
      blocks: string[];
      turns: { evidence: string }[];
    };
    commits?: unknown;
    evidence: { path: string }[];
  };

// The saved record, with `history` given back as one array of the entries above.
type Saved = Omit<
  RunReportState & EndedRecord,
  "history" | "checkAttempts" | "retryOf"
> & {
  history: SavedEntry[];
  checkAttempts: (NonNullable<RunReportState["checkAttempts"]>[number] &
    NonNullable<EndedRecord["checkAttempts"]>[number] & { head?: string })[];
  currentHead?: string;
  correctionCycles?: number;
  publication?: unknown;
  prTitle?: unknown;
  prBody?: unknown;
};

function phaseEntry(saved: Saved, phase: string) {
  const entry = saved.history.find((item) => item.phase === phase);
  assert.ok(entry);
  return entry;
}

const isSaved = (value: unknown): value is Saved =>
  isRecord(value) &&
  typeof value.status === "string" &&
  Array.isArray(value.history);

interface PhaseContext {
  head?: string;
  baseline?: boolean;
  captureEvidence: (item: unknown) => Promise<InvalidResultTurn["evidence"]>;
}

type Script = (phase: string, context: PhaseContext) => unknown;

type Publication = NonNullable<Parameters<typeof runTask>[3]>["publication"];

// Runs the pilot task; `script(phase, context)` returns or throws for a phase, or returns undefined for the default.
async function run(
  script: Script,
  { publication }: { publication?: Publication } = {},
) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-invalid-"));
  const phases: string[] = [];
  const checked: (string | undefined)[] = [];
  try {
    const options = {
      coordinatorIdentity,
      ...(publication ? { publication } : {}),
    };
    const settled = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          phases.push(phase);
          if (phase === "checks") checked.push(context.head);
          const outcome = await script(phase, context);
          if (outcome) return outcome;

          if (phase === "checks") return { result: "passed" };
          assert.fail(`unscripted phase ${phase}`);
        },
      },
      stateDirectory,
      options,
    ).then(
      (state): { state: { status: string }; error?: undefined } => ({ state }),
      (error: unknown): { state?: undefined; error: unknown } => ({ error }),
    );
    const saved = readJson(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8"),
    );
    assert.ok(isSaved(saved));
    return { ...settled, saved, phases, checked };
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const implementationInvalid = (head: string | undefined) => (phase: string) => {
  if (phase === "implementation") throw invalidResult("implementation", head);
};

// A publication that fails the test when anything is pushed, created or written.
function untouchablePublication(events: string[]) {
  const forbidden = (name: string) => async () => {
    events.push(name);
    throw new Error(`${name} must not be called`);
  };
  return {
    git: new Proxy(
      {},
      { get: (_target, name) => forbidden(`git.${String(name)}`) },
    ),
    tracker: new Proxy(
      {},
      { get: (_target, name) => forbidden(`tracker.${String(name)}`) },
    ),
  };
}

for (const writers of [false, true]) {
  test(`an implementation result still invalid after the resume, with a commit (writers ${writers ? "on" : "off"}), ends failed with the commit checked and nothing published`, async () => {
    const events: string[] = [];
    const { state, saved, phases, checked } = await run(
      implementationInvalid(modelHead),
      writers ? { publication: untouchablePublication(events) } : {},
    );
    assert.ok(state);
    assert.equal(state.status, "failed");
    assert.equal(saved.status, "failed");
    assert.equal(saved.reasonKind, "invalid-result");
    assert.equal(saved.failedPhase, undefined);
    assert.equal(saved.currentHead, modelHead);
    // Checks ran on the git head and were recorded; no correction cycle and no review followed.
    assert.deepEqual(phases, ["implementation", "checks"]);
    assert.deepEqual(checked, [modelHead]);
    assert.equal(saved.checkAttempts.length, 1);
    assert.equal(saved.checkAttempts[0]?.head, modelHead);
    assert.equal(saved.correctionCycles, 0);
    assert.deepEqual(events, []);
    assert.equal(saved.publication, undefined);
    assert.equal(saved.prTitle, undefined);
    assert.equal(saved.prBody, undefined);
    const entry = phaseEntry(saved, "implementation");
    assert.notEqual(entry.status, "failed");
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.modelWork, { head: modelHead });
    assert.deepEqual(JSON.parse(JSON.stringify(entry.invalidResult)), {
      kind: "invalid",
      error: PARSE_ERROR,
      blocks: [RAW],
      turns: [1, 2].map((turn) => ({
        kind: "invalid",
        error: PARSE_ERROR,
        blocks: [RAW],
        evidence: `evidence/pilot-task/implementation-attempt-001-${turn}.json`,
      })),
    });
    // Nothing the coordinator acts on comes from the damaged text.
    assert.deepEqual(saved.implementationReport, {
      edited: true,
    });
  });
}

test("an implementation result still invalid with no head move runs no checks and keeps the raw block", async () => {
  const { state, saved, phases } = await run(implementationInvalid(undefined));
  assert.ok(state);
  assert.equal(state.status, "failed");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.deepEqual(phases, ["implementation"]);
  assert.equal(saved.checkAttempts.length, 0);
  assert.equal(saved.currentHead, task.input.head);
  const entry = phaseEntry(saved, "implementation");
  assert.equal(entry.modelWork, undefined);
  assert.deepEqual(entry.invalidResult.blocks, [RAW]);
  assert.equal(saved.implementationReport, undefined);
});

test("a correction result still invalid ends failed with the correction commit as the head, checked once and not corrected again", async () => {
  const correctionHead = "4".repeat(40);
  const { state, saved, phases, checked } = await run(
    (phase: string, context: PhaseContext) => {
      if (phase === "implementation")
        return {
          result: "implemented",
          head: modelHead,
          prTitle: "feat: update behavior",
          prSummary: "Change\n\n```text\nsave\n```",
          prEvidence: "Before and after",
          prMergeDanger: "Door and scope",
        };
      // The starting commit passes, so each failure at the model's heads is introduced (and so correctable).
      if (phase === "checks")
        return context.baseline
          ? { result: "passed" }
          : { result: "failed", findings: ["check-01 boom"] };
      if (phase === "correction")
        throw invalidResult("correction", correctionHead);
    },
  );
  assert.ok(state);
  assert.equal(state.status, "failed");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.equal(saved.failedPhase, undefined);
  assert.equal(saved.currentHead, correctionHead);
  assert.equal(saved.correctionCycles, 0);
  assert.equal(phases.filter((phase) => phase === "correction").length, 1);
  assert.equal(checked.at(-1), correctionHead);
  assert.equal(saved.checkAttempts.at(-1)?.head, correctionHead);
  const entry = phaseEntry(saved, "correction");
  assert.equal(entry.status, "invalid-result");
  assert.deepEqual(entry.invalidResult.blocks, [RAW]);
  assert.deepEqual(entry.modelWork, { head: correctionHead });
});

test("a missing result after the resume ends failed, as an ordinary error", async () => {
  const { error, saved } = await run((phase: string) => {
    if (phase === "implementation")
      throw new Error("Agent output contained no <factory-result> block");
  });
  assert.ok(error instanceof Error);
  assert.match(error.message, /contained no <factory-result> block/);
  assert.equal(saved.status, "failed");
  assert.equal(saved.failedPhase, "implementation");
});

test("the checks on the kept head throwing still ends failed invalid-result, with the checks error on the entry and the report saying they could not complete", async () => {
  const { state, error, saved, phases } = await run((phase: string) => {
    if (phase === "implementation")
      throw invalidResult("implementation", modelHead);
    if (phase === "checks") throw new Error("checks sandbox crashed");
  });
  assert.equal(error, undefined);
  assert.ok(state);
  assert.equal(state.status, "failed");
  assert.equal(saved.status, "failed");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.equal(saved.failedPhase, undefined);
  assert.equal(saved.error, undefined);
  assert.equal(saved.currentHead, modelHead);
  assert.deepEqual(phases, ["implementation", "checks"]);
  const entry = phaseEntry(saved, "implementation");
  assert.equal(entry.status, "invalid-result");
  assert.deepEqual(entry.modelWork, { head: modelHead });
  assert.equal(entry.checksError, "checks sandbox crashed");
  const body = buildRunReport(saved);
  assert.match(body, /checks could not complete on it/i);
  assert.match(body, /checks sandbox crashed/);
  assert.doesNotMatch(body, /The configured checks ran on it, once/);
});

test("the commits the phase made are recorded on its entry beside the head", async () => {
  const { saved } = await run(implementationInvalid(modelHead));
  const entry = phaseEntry(saved, "implementation");
  assert.deepEqual(entry.commits, [{ sha: modelHead }]);
  assert.deepEqual(entry.modelWork, { head: modelHead });
  const none = await run(implementationInvalid(undefined));
  assert.deepEqual(phaseEntry(none.saved, "implementation").commits, []);
});

test("a real run keeps both turns' evidence paths on the entry, and the ended-run summary lists them", async () => {
  const stateDirectory = "/state";
  const { saved } = await run(async (phase: string, context: PhaseContext) => {
    if (phase !== "implementation") return undefined;
    // The runner captures each turn's evidence through the context as it goes, then throws the typed error.
    const turns: InvalidResultTurn["evidence"][] = [];
    for (const turn of [1, 2])
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      turns.push(await context.captureEvidence({ turn }));
    const error = invalidResult("implementation", modelHead);
    error.turns.forEach((item, index) => {
      item.evidence = turns[index];
    });
    throw error;
  });
  const entry = phaseEntry(saved, "implementation");
  const turnPaths = entry.invalidResult.turns.map((turn) => turn.evidence);
  assert.equal(turnPaths.length, 2);
  assert.notEqual(turnPaths[0], turnPaths[1]);
  assert.deepEqual(
    entry.evidence.map((item) => item.path).slice(0, 2),
    turnPaths,
  );
  const summary = describeEndedRun({ state: saved, stateDirectory });
  for (const path of turnPaths)
    assert.ok(summary.evidence.includes(resolve(stateDirectory, path)), path);
});
