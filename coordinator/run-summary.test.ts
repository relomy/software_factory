// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  quiet,
  readState,
  runners,
  withSource,
  type RunContext,
} from "./cli-independent-task-fixtures.ts";
import { readModelCommands } from "./model-commands.ts";
import { createProcessDiagnostics } from "./process-diagnostics.ts";
import { buildRunSummary, implementPhaseFacts } from "./run-summary.ts";
import {
  countRevisionResolutions,
  dropped,
  phaseAt,
  readSummary,
  writeSession,
  type SessionShape,
} from "./run-summary-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const summaryFiles = async (directory: string) =>
  (await readdir(directory)).filter((name) =>
    /^run-summary-.+\.json$/u.test(name),
  );

async function lifecycle(directory: string) {
  return (
    await readFile(join(directory, "coordinator-lifecycle.jsonl"), "utf8")
  )
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry) as Record<string, unknown>);
}

type Captured = RunContext & {
  captureEvidence: (evidence: unknown) => Promise<unknown>;
};

// A phase runner that hands each phase's session to the coordinator the way the real runner does, then answers with
// the scripted result.
function sessionRunner(
  sessions: Record<string, string>,
  answer: (phase: string, context: Captured) => unknown,
) {
  return async () => ({
    async run(phase: string, context: Captured) {
      const path = sessions[phase];
      if (path)
        await context.captureEvidence({
          modelCommands: await readModelCommands("claude", path),
        });
      return answer(phase, context);
    },
  });
}

// A commit object on top of the context's current head: heads must exist, and a check keys on which head it reads.
const commitOn = (
  context: { runRepository: { repositoryPath: string } },
  parent: string,
  message: string,
) =>
  git(
    context.runRepository.repositoryPath,
    "commit-tree",
    `${parent}^{tree}`,
    "-p",
    parent,
    "-m",
    message,
  );

test("a real run with implementation, review and one correction writes a complete entry for each, each submission as the model sent it", () =>
  withSource(async ({ stateDir, args }) => {
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    const shapes: Record<string, SessionShape> = {
      implementation: { reads: 1, exit: 2, output: 20 },
      correction: { reads: 2, exit: 3, output: 21 },
      review: { reads: 3, exit: 4, output: 22 },
    };
    const sessions = Object.fromEntries(
      Object.keys(shapes).map((phase) => [
        phase,
        join(diagnostics, "claude-sessions", `${phase}.jsonl`),
      ]),
    );
    let implemented = "";
    // What each model sent, wrapper and `null` fields included; the runner returns something else.
    const submitted: Record<string, unknown> = {
      implementation: { report: { result: "implemented", extra: null } },
      correction: { report: { result: "implemented", extra: null } },
      review: { report: { result: "reviewed", prSummary: null } },
    };
    const refused = {
      error: "'findings' is not allowed",
      input: { report: { findings: [] } },
    };
    for (const [phase, shape] of Object.entries(shapes))
      shape.attempts = [
        ...(phase === "review"
          ? [{ input: refused.input, error: refused.error }]
          : []),
        { input: submitted[phase] },
      ];
    await Promise.all(
      Object.entries(shapes).map(([phase, shape]) =>
        writeSession(sessions[phase]!, shape),
      ),
    );
    const code = await quiet(args(), {
      createPhaseRunner: sessionRunner(sessions, (phase, context) => {
        if (phase === "implementation") {
          implemented = commitOn(context, context.currentHead, "implement");
          return {
            result: "implemented",
            head: implemented,
            droppedNote: dropped,
          };
        }
        if (phase === "correction")
          return {
            result: "implemented",
            head: commitOn(context, implemented, "correct"),
            droppedNote: dropped,
          };
        if (phase === "checks")
          return context.head === implemented
            ? { result: "failed", findings: ["check-01 exited with code 1"] }
            : { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          droppedNote: dropped,
        };
      }),
    });
    assert.equal(code, 0);
    const [file] = await summaryFiles(diagnostics);
    const path = join(diagnostics, file!);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const summary = await readSummary(path);
    const events = await lifecycle(diagnostics);
    const started = events.find(({ event }) => event === "run-started")!;
    const ended = events.find(({ event }) => event === "run-ended")!;
    assert.equal(file, `run-summary-${started.runId}.json`);
    assert.equal(summary.runId, started.runId);
    assert.equal(summary.coordinatorCommit, started.coordinatorCommit);
    assert.equal(summary.coordinatorDirty, started.coordinatorDirty);
    assert.equal(summary.outcome?.status, ended.status);
    assert.deepEqual(
      summary.phases.map(({ kind, attempt }) => [kind, attempt]),
      [
        ["implementation", 1],
        ["correction", 1],
        ["review", 1],
      ],
    );
    const history = (
      (await readState(stateDir)) as {
        history: { phase: string; at: string; completedAt: string }[];
      }
    ).history;
    for (const [phase, shape] of Object.entries(shapes)) {
      const entry = summary.phases.find(({ kind }) => kind === phase)!;
      const saved = history.find((record) => record.phase === phase)!;
      assert.deepEqual(entry.sessions, [`claude-sessions/${phase}.jsonl`]);
      assert.equal(entry.sessionStatus, "ok", phase);
      assert.equal(entry.startedAt, saved.at, phase);
      assert.equal(entry.endedAt, saved.completedAt, phase);
      assert.equal(entry.toolCalls?.Read, shape.reads, phase);
      assert.equal(entry.toolCalls?.Bash, 1, phase);
      assert.equal(
        entry.modelCommands[0]!.commands[0]!.exitCode,
        shape.exit,
        phase,
      );
      assert.equal(entry.usage.output, shape.output, phase);
      const attempts = entry.submissions.available
        ? entry.submissions.attempts
        : [];
      assert.deepEqual(
        attempts.map(({ submitted: sent, status, error }) => ({
          submitted: sent,
          status,
          error,
        })),
        phase === "review"
          ? [
              {
                submitted: refused.input,
                status: "rejected",
                error: refused.error,
              },
              {
                submitted: submitted[phase],
                status: "accepted",
                error: undefined,
              },
            ]
          : [
              {
                submitted: submitted[phase],
                status: "accepted",
                error: undefined,
              },
            ],
        phase,
      );
      assert.equal(entry.incomplete, false, phase);
    }
  }));

test("a correction and a continuation each get an entry mapped to their own session", () =>
  withSource(async ({ root }) => {
    const diagnostics = join(root, "diagnostics");
    await Promise.all(
      ["a", "b", "c"].map((name) =>
        writeSession(join(diagnostics, "claude-sessions", `${name}.jsonl`)),
      ),
    );
    const record = (name: string) =>
      readModelCommands("claude", join(diagnostics, "claude-sessions", name));
    const state = {
      history: [
        {
          phase: "implementation",
          attempt: 1,
          at: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:01:00.000Z",
          submittedResult: { result: "implemented", note: "first" },
          continuation: { resumed: true },
          modelCommands: [await record("a.jsonl"), await record("b.jsonl")],
        },
        {
          phase: "correction",
          attempt: 1,
          at: "2026-01-01T00:02:00.000Z",
          completedAt: "2026-01-01T00:03:00.000Z",
          submittedResult: { result: "implemented", note: "corrected" },
          modelCommands: [await record("c.jsonl")],
        },
      ],
    };
    const summary = await buildRunSummary({
      runId: "r1",
      target: null,
      operation: "implement",
      revision: { coordinatorCommit: "abc", coordinatorDirty: false },
      outcome: null,
      phases: implementPhaseFacts(state),
      diagnosticsDirectory: diagnostics,
    });
    assert.deepEqual(
      summary.phases.map(({ kind, sessions }) => [kind, sessions]),
      [
        ["implementation", ["claude-sessions/a.jsonl"]],
        ["continuation", ["claude-sessions/b.jsonl"]],
        ["correction", ["claude-sessions/c.jsonl"]],
      ],
    );
    assert.deepEqual(summary.phases[2]!.submissions, {
      available: true,
      attempts: [
        {
          session: "claude-sessions/c.jsonl",
          submitted: {},
          status: "accepted",
        },
      ],
    });
    assert.equal(summary.phases[2]!.toolCalls?.Bash, 1);
  }));

test("a phase with no session, or an unreadable one, is an unavailable entry and an unfinished phase is incomplete", async () => {
  const summary = await buildRunSummary({
    runId: "r1",
    target: null,
    operation: "implement",
    revision: { coordinatorCommit: "abc", coordinatorDirty: null },
    outcome: null,
    diagnosticsDirectory: "/nowhere",
    phases: implementPhaseFacts({
      history: [
        {
          phase: "review",
          attempt: 1,
          at: "2026-01-01T00:00:00.000Z",
          modelCommands: [
            {
              provider: "claude",
              sessionPath: "/nowhere/missing.jsonl",
              commands: [],
              unavailable: true,
            },
          ],
        },
        { phase: "correction", attempt: 1, at: "2026-01-01T00:00:00.000Z" },
      ],
    }),
  });
  assert.deepEqual(
    summary.phases.map(({ submissions }) => submissions),
    [
      { available: false, reason: "session-unavailable" },
      { available: false, reason: "no-session" },
    ],
  );
  assert.deepEqual(
    summary.phases.map(({ sessionStatus, incomplete }) => [
      sessionStatus,
      incomplete,
    ]),
    [
      ["unavailable", true],
      ["unavailable", true],
    ],
  );
});

test("a phase with a result and no error but no end time is incomplete, and the same phase with an end time is not", async () => {
  const build = (endedAt?: string) =>
    buildRunSummary({
      runId: "r1",
      target: null,
      operation: "implement",
      revision: { coordinatorCommit: "abc", coordinatorDirty: false },
      outcome: null,
      diagnosticsDirectory: "/nowhere",
      phases: [
        {
          kind: "implementation",
          attempt: 1,
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt,
          result: { result: "implemented" },
        },
      ],
    });
  assert.equal((await build()).phases[0]!.incomplete, true);
  assert.equal(
    (await build("2026-01-01T00:01:00.000Z")).phases[0]!.incomplete,
    false,
  );
});

test("a Codex session's tool calls are not counted, which is not the same as none", () =>
  withSource(async ({ root }) => {
    const codex: ReturnType<typeof implementPhaseFacts> = implementPhaseFacts({
      history: [
        {
          phase: "implementation",
          attempt: 1,
          at: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:01:00.000Z",
          submittedResult: { result: "implemented" },
          modelCommands: [
            {
              provider: "codex",
              sessionPath: join(root, "codex.jsonl"),
              commands: [],
            },
          ],
        },
      ],
    });
    const none = await buildRunSummary({
      runId: "r1",
      target: null,
      operation: "implement",
      revision: { coordinatorCommit: "abc", coordinatorDirty: false },
      outcome: null,
      diagnosticsDirectory: root,
      phases: codex,
    });
    const entry = none.phases[0]!;
    assert.equal(entry.toolCalls, null);
    assert.equal(entry.toolCallsUnavailable, "codex");
    // A Claude session that made no calls was counted: zero calls is `{}`.
    await writeFile(join(root, "claude.jsonl"), "");
    const counted = await buildRunSummary({
      runId: "r1",
      target: null,
      operation: "implement",
      revision: { coordinatorCommit: "abc", coordinatorDirty: false },
      outcome: null,
      diagnosticsDirectory: root,
      phases: [
        {
          kind: "implementation",
          attempt: 1,
          modelCommands: [
            {
              provider: "claude",
              sessionPath: join(root, "claude.jsonl"),
              commands: [],
            },
          ],
        },
      ],
    });
    assert.deepEqual(counted.phases[0]!.toolCalls, {});
    assert.equal(counted.phases[0]!.toolCallsUnavailable, null);
  }));

test("a Codex session's final message is one submission whose acceptance is unknown", () =>
  withSource(async ({ root }) => {
    const codex = implementPhaseFacts({
      history: [
        {
          phase: "implementation",
          attempt: 1,
          at: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:01:00.000Z",
          submittedResult: { result: "implemented" },
          modelCommands: [
            {
              provider: "codex",
              sessionPath: join(root, "codex.jsonl"),
              commands: [],
            },
          ],
        },
      ],
    });
    const build = () =>
      buildRunSummary({
        runId: "r1",
        target: null,
        operation: "implement",
        revision: { coordinatorCommit: "abc", coordinatorDirty: false },
        outcome: null,
        diagnosticsDirectory: root,
        phases: codex,
      });
    assert.deepEqual((await build()).phases[0]!.submissions, {
      available: false,
      reason: "session-unreadable",
    });
    const message = { report: { result: "implemented", note: null } };
    await writeFile(
      join(root, "codex.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "agent_message", text: JSON.stringify(message) },
        },
      })}\n`,
    );
    assert.deepEqual((await build()).phases[0]!.submissions, {
      available: true,
      attempts: [{ session: "codex.jsonl", submitted: message, status: null }],
    });
  }));

test("a transcript line that cannot be parsed is counted and the phase is marked partial", () =>
  withSource(async ({ root }) => {
    const whole = {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "a",
            name: "StructuredOutput",
            input: { n: 1 },
          },
        ],
      },
    };
    await writeFile(
      join(root, "cut.jsonl"),
      `${JSON.stringify(whole)}\n{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b","name":"StructuredOutput","input":{"n"`,
    );
    const summary = await buildRunSummary({
      runId: "r1",
      target: null,
      operation: "implement",
      revision: { coordinatorCommit: "abc", coordinatorDirty: false },
      outcome: null,
      diagnosticsDirectory: root,
      phases: [
        {
          kind: "implementation",
          attempt: 1,
          modelCommands: [
            {
              provider: "claude",
              sessionPath: join(root, "cut.jsonl"),
              commands: [],
            },
          ],
        },
      ],
    });
    const entry = summary.phases[0]!;
    assert.deepEqual(entry.submissions, {
      available: true,
      unparsableLines: 1,
      attempts: [
        { session: "cut.jsonl", submitted: { n: 1 }, status: "unanswered" },
      ],
    });
    assert.equal(entry.sessionStatus, "partial");
  }));

test("a failing summary write is reported through onError and never throws", async () => {
  const errors: unknown[] = [];
  const diagnostics = createProcessDiagnostics({
    diagnosticsDirectory: "/unwritable",
    taskId: "task",
    runId: "r",
    onError: (error) => errors.push(error),
    write: () => {
      throw new Error("read-only");
    },
  });
  await diagnostics.recordSummary(() => ({}));
  await diagnostics.recordSummary(() => {
    throw new Error("build failed");
  });
  assert.equal(errors.length, 2);
});

test("a failing summary write leaves the run's outcome and exit code unchanged", () =>
  withSource(async ({ stateDir, args }) => {
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    const base = runners();
    const code = await quiet(args(), {
      // The run id is in the lifecycle before the runner is created: a directory where the summary goes fails its write.
      createPhaseRunner: async (
        ...rest: Parameters<typeof base.createPhaseRunner>
      ) => {
        const [{ runId }] = (await lifecycle(diagnostics)).slice(-1) as [
          { runId: string },
        ];
        await mkdir(join(diagnostics, `run-summary-${runId}.json`));
        return base.createPhaseRunner(...rest);
      },
    });
    assert.equal(code, 0);
    assert.equal(
      ((await readState(stateDir)) as { status: string }).status,
      "human-review",
    );
    assert.equal(
      (await lifecycle(diagnostics)).some(({ event }) => event === "run-ended"),
      true,
    );
  }));

test("a failed run still writes a summary with the unfinished phase incomplete", () =>
  withSource(async ({ stateDir, args }) => {
    const code = await quiet(args(), {
      createPhaseRunner: async () => ({
        run: async () => {
          throw new Error("model crashed");
        },
      }),
    });
    assert.notEqual(code, 0);
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    const [file] = await summaryFiles(diagnostics);
    const summary = await readSummary(join(diagnostics, file!));
    assert.equal(summary.outcome?.status, "failed");
    assert.equal(phaseAt(summary, 0).kind, "implementation");
    assert.equal(phaseAt(summary, 0).incomplete, true);
  }));

test("a signalled run writes a summary with the interrupted phase incomplete", () =>
  withSource(async ({ stateDir, args }) => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const done = quiet(args(), {
      createPhaseRunner: async () => ({
        run: (_phase: string, { signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            started();
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
      }),
    });
    await running;
    process.emit("SIGTERM");
    assert.equal(await done, 1);
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    const [file] = await summaryFiles(diagnostics);
    const summary = await readSummary(join(diagnostics, file!));
    assert.equal(phaseAt(summary, 0).incomplete, true);
  }));

test("a run whose phase runner cannot be created writes a summary with no phases and no outcome", () =>
  withSource(async ({ stateDir, args }) => {
    await assert.rejects(
      quiet(args(), {
        createPhaseRunner: async () => {
          throw new Error("no runner");
        },
      }),
      /no runner/u,
    );
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    const files = await summaryFiles(diagnostics);
    assert.equal(files.length, 1);
    const summary = await readSummary(join(diagnostics, files[0]!));
    assert.deepEqual(summary.phases, []);
    assert.equal(summary.outcome, null);
  }));

test("a run refused because the task already has a saved state writes its own summary and leaves the first run's alone", () =>
  withSource(async ({ stateDir, args }) => {
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    assert.equal(await quiet(args(), runners()), 0);
    const [first] = await summaryFiles(diagnostics);
    const firstText = await readFile(join(diagnostics, first!), "utf8");
    await assert.rejects(
      quiet(args(), runners()),
      /already has a state record/u,
    );
    const files = await summaryFiles(diagnostics);
    assert.equal(files.length, 2);
    const refused = files.find((name) => name !== first)!;
    const summary = await readSummary(join(diagnostics, refused));
    assert.deepEqual(summary.phases, []);
    assert.equal(summary.outcome, null);
    assert.equal(await readFile(join(diagnostics, first!), "utf8"), firstText);
  }));

test("two real runs of the same task leave both run summaries", () =>
  withSource(async ({ stateDir, args }) => {
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    assert.equal(
      await quiet(
        args(),
        runners({ checks: () => ({ result: "failed", findings: ["x"] }) }),
      ),
      2,
    );
    const [first] = await summaryFiles(diagnostics);
    const firstText = await readFile(join(diagnostics, first!), "utf8");
    assert.equal(await quiet(args("--resume-checks"), runners()), 0);
    const files = await summaryFiles(diagnostics);
    assert.equal(files.length, 2);
    assert.equal(await readFile(join(diagnostics, first!), "utf8"), firstText);
    const runIds = (await lifecycle(diagnostics))
      .filter(({ event }) => event === "run-started")
      .map(({ runId }) => `run-summary-${String(runId)}.json`);
    assert.deepEqual([...files].sort(), [...runIds].sort());
  }));

test("an Implement run resolves the coordinator revision once, and the summary reuses it", () =>
  withSource(async ({ root, args }) => {
    const resolutions = await countRevisionResolutions(root, async () => {
      assert.equal(await quiet(args(), runners()), 0);
    });
    assert.equal(resolutions, 1);
  }));

test("a blank transcript line is skipped, not counted as unparsable", () =>
  withSource(async ({ root }) => {
    const whole = {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "a",
            name: "StructuredOutput",
            input: { n: 1 },
          },
        ],
      },
    };
    await writeFile(
      join(root, "blank.jsonl"),
      `${JSON.stringify(whole)}\n\n   \n{}\n`,
    );
    const summary = await buildRunSummary({
      runId: "r1",
      target: null,
      operation: "implement",
      revision: { coordinatorCommit: "abc", coordinatorDirty: false },
      outcome: null,
      diagnosticsDirectory: root,
      phases: [
        {
          kind: "implementation",
          attempt: 1,
          modelCommands: [
            {
              provider: "claude",
              sessionPath: join(root, "blank.jsonl"),
              commands: [],
            },
          ],
        },
      ],
    });
    const entry = summary.phases[0]!;
    assert.ok(entry.submissions.available);
    assert.equal("unparsableLines" in entry.submissions, false);
    assert.notEqual(entry.sessionStatus, "partial");
  }));

test("a review's standards session (ADR 0020) stays in the phase's first attempt, and a resumed turn is the continuation", () => {
  const session = (sessionPath: string, standardsReview?: true) => ({
    provider: "claude",
    sessionPath,
    commands: [],
    ...(standardsReview ? { standardsReview } : {}),
  });
  const paths = (facts: ReturnType<typeof implementPhaseFacts>) =>
    facts.map((fact) => [
      fact.kind,
      fact.modelCommands?.map((record) => record.sessionPath),
    ]);
  const entry = (modelCommands: unknown[], resumed: boolean) =>
    implementPhaseFacts({
      history: [
        {
          phase: "review",
          attempt: 1,
          at: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:01:00.000Z",
          submittedResult: { result: "reviewed" },
          continuation: { resumed },
          modelCommands,
        },
      ],
    });
  assert.deepEqual(
    paths(
      entry([session("standards.jsonl", true), session("review.jsonl")], false),
    ),
    [["review", ["standards.jsonl", "review.jsonl"]]],
  );
  assert.deepEqual(
    paths(
      entry(
        [
          session("standards.jsonl", true),
          session("review.jsonl"),
          session("resumed.jsonl"),
        ],
        true,
      ),
    ),
    [
      ["review", ["standards.jsonl", "review.jsonl"]],
      ["continuation", ["resumed.jsonl"]],
    ],
  );
});
