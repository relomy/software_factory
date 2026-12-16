// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  quiet,
  readState,
  runners,
  withSource,
  type RunContext,
} from "./cli-independent-task-fixtures.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { readModelCommands } from "./model-commands.ts";
import { createProcessDiagnostics } from "./process-diagnostics.ts";
import { buildRunSummary, implementPhaseFacts } from "./run-summary.ts";
import { report } from "./fixtures/explore.mjs";

interface Entry {
  kind: string;
  attempt: number;
  startedAt: string;
  endedAt: string;
  incomplete: boolean;
  sessions: string[];
  sessionStatus: string;
  toolCalls: Record<string, number>;
  modelCommands: { commands: { command: string; exitCode?: number }[] }[];
  usage: { output: number };
  result: { result?: string };
}
interface View {
  runId: string;
  coordinatorCommit: string;
  coordinatorDirty: boolean | null;
  outcome: { status?: string; terminationReason?: string };
  phases: Entry[];
}

async function readSummary(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as View;
}

function phaseAt(summary: View, index: number) {
  const entry = summary.phases[index];
  assert.ok(entry, `phase ${index}`);
  return entry;
}

const line = (record: unknown) => `${JSON.stringify(record)}\n`;

// A Claude session: one failing shell command, a structured result, and usage on the assistant turn.
async function writeSession(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          id: "m1",
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 40,
          },
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "false" },
            },
            { type: "tool_use", id: "t2", name: "Read", input: {} },
            { type: "tool_use", id: "t3", name: "StructuredOutput", input: {} },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content: "Exit code 2\nboom",
            },
          ],
        },
      },
      // A resumed session repeats an earlier call: it counts once.
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          id: "m1",
          content: [{ type: "tool_use", id: "t2", name: "Read", input: {} }],
        },
      },
    ]
      .map(line)
      .join(""),
  );
}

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

test("a finished implement run writes one private summary entry per phase attempt with the session's facts", () =>
  withSource(async ({ stateDir, args }) => {
    const diagnostics = join(stateDir, "diagnostics", "task-one");
    const session = join(diagnostics, "claude-sessions", "s1.jsonl");
    await writeSession(session);
    const recorded = runners();
    const base = recorded.createPhaseRunner;
    const code = await quiet(args(), {
      createPhaseRunner: async (...rest: Parameters<typeof base>) => {
        const runner = await base(...rest);
        return {
          async run(
            phase: string,
            context: RunContext & {
              captureEvidence: (evidence: unknown) => Promise<unknown>;
            },
          ) {
            if (phase === "implementation")
              await context.captureEvidence({
                modelCommands: await readModelCommands("claude", session),
              });
            return runner.run(phase, context);
          },
        };
      },
    });
    assert.equal(code, 0);
    const files = await summaryFiles(diagnostics);
    assert.equal(files.length, 1);
    const path = join(diagnostics, files[0]!);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const summary = await readSummary(path);
    const events = await lifecycle(diagnostics);
    const started = events.find(({ event }) => event === "run-started")!;
    const ended = events.find(({ event }) => event === "run-ended")!;
    assert.equal(files[0], `run-summary-${started.runId}.json`);
    assert.equal(summary.runId, started.runId);
    assert.equal(summary.coordinatorCommit, started.coordinatorCommit);
    assert.equal(summary.coordinatorDirty, started.coordinatorDirty);
    assert.equal(summary.outcome.status, ended.status);
    assert.deepEqual(
      summary.phases.map(({ kind, attempt }) => [kind, attempt]),
      [
        ["implementation", 1],
        ["review", 1],
      ],
    );
    const implementation = phaseAt(summary, 0);
    const review = phaseAt(summary, 1);
    assert.deepEqual(implementation.sessions, ["claude-sessions/s1.jsonl"]);
    assert.equal(implementation.sessionStatus, "ok");
    assert.deepEqual(implementation.toolCalls, {
      Bash: 1,
      Read: 1,
      StructuredOutput: 1,
    });
    assert.equal(
      implementation.modelCommands[0]!.commands[0]!.command,
      "false",
    );
    assert.equal(implementation.modelCommands[0]!.commands[0]!.exitCode, 2);
    assert.equal(implementation.usage.output, 20);
    assert.equal(implementation.result.result, "implemented");
    assert.equal(implementation.incomplete, false);
    const history = (
      (await readState(stateDir)) as {
        history: { at: string; completedAt: string }[];
      }
    ).history[0]!;
    assert.equal(implementation.startedAt, history.at);
    assert.equal(implementation.endedAt, history.completedAt);
    assert.equal(review.sessionStatus, "unavailable");
  }));

test("a correction and a continuation each get an entry mapped to their own session", async () => {
  const root = (await import("node:os")).tmpdir();
  const diagnostics = join(root, `run-summary-${process.pid}`);
  await writeSession(join(diagnostics, "claude-sessions", "a.jsonl"));
  await writeSession(join(diagnostics, "claude-sessions", "b.jsonl"));
  await writeSession(join(diagnostics, "claude-sessions", "c.jsonl"));
  const record = (name: string) =>
    readModelCommands("claude", join(diagnostics, "claude-sessions", name));
  const state = {
    history: [
      {
        phase: "implementation",
        attempt: 1,
        at: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        result: { result: "implemented" },
        continuation: { resumed: true },
        modelCommands: [await record("a.jsonl"), await record("b.jsonl")],
      },
      {
        phase: "correction",
        attempt: 1,
        at: "2026-01-01T00:02:00.000Z",
        completedAt: "2026-01-01T00:03:00.000Z",
        result: { result: "corrected" },
        modelCommands: [await record("c.jsonl")],
      },
    ],
  };
  const summary = await buildRunSummary({
    runId: "r1",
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
  assert.deepEqual(summary.phases[2]!.result, { result: "corrected" });
  assert.equal(summary.phases[2]!.toolCalls.Bash, 1);
});

test("a phase with no session, or an unreadable one, is an unavailable entry and an unfinished phase is incomplete", async () => {
  const summary = await buildRunSummary({
    runId: "r1",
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

test("a second run of the same task keeps the first run's summary", async () => {
  const written: string[] = [];
  await Promise.all(
    ["run-1", "run-2"].map((runId) =>
      createProcessDiagnostics({
        diagnosticsDirectory: "/state/diagnostics/task",
        taskId: "task",
        runId,
        write: (path) => written.push(path),
      }).recordSummary(() => ({ runId })),
    ),
  );
  assert.deepEqual(written, [
    "/state/diagnostics/task/run-summary-run-1.json",
    "/state/diagnostics/task/run-summary-run-2.json",
  ]);
});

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
    assert.equal(summary.outcome.status, "failed");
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

test("an Explore run writes an entry for the explore phase", async (t) => {
  const f = await exploreFixture(t);
  const directory = join(f.args[2]!, "state");
  f.dependencies.createPhaseRunner = async () =>
    ({
      run: async (
        _phase: string,
        request: { captureEvidence: (evidence: unknown) => Promise<unknown> },
      ) => {
        const session = join(directory, "claude-sessions", "e.jsonl");
        await writeSession(session);
        await request.captureEvidence({
          modelCommands: await readModelCommands("claude", session),
        });
        return report;
      },
      close: async () => {},
    }) as never;
  const { main } = await import("./cli.ts");
  assert.equal(await main(f.args, f.dependencies), 0);
  const { runId } = await f.saved();
  const diagnostics = join(directory, "diagnostics", runId);
  const summary = await readSummary(
    join(diagnostics, `run-summary-${runId}.json`),
  );
  assert.equal(summary.runId, runId);
  assert.equal(summary.phases.length, 1);
  const entry = phaseAt(summary, 0);
  assert.equal(entry.kind, "explore");
  assert.equal(entry.incomplete, false);
  assert.equal(entry.toolCalls.Bash, 1);
  assert.equal(entry.modelCommands[0]!.commands[0]!.exitCode, 2);
  assert.equal(entry.usage.output, 20);
  assert.equal(entry.result.result, report.result);
  assert.deepEqual(entry.sessions, [
    join("..", "..", "claude-sessions", "e.jsonl"),
  ]);
  assert.equal(summary.outcome.terminationReason, "normal");
});
