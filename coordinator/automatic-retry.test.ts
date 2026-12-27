// The one automatic retry of a transient fault (ADR 0009 amendment, #858): a model or checks phase that throws a
// transient fault is run once more inside the same run, recorded in the run state, within the deadline, and never counted as a
// new run. A second transient fault, a deterministic one, a phase that left model work and an aborted run stop as they
// did before. The engine runs with the fixture runner; the outputs are the saved end, the CLI summary and the report body.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { describeEndedRun } from "./cli-output.ts";
import { runTask } from "./engine.ts";
import {
  commit,
  environment,
  fakeTracker,
  options,
  prText,
  task,
} from "./final-review-fixture.ts";
import type { TrackerEvent } from "./final-review-fixture.ts";
import { exitCodeOf, readRunOutcome } from "./run-outcome-read.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { fields, text } from "./shape-parsers.ts";

// `describeEndedRun` takes any saved record; the inferred signature is narrower than what a saved JSON record is.
const describeEnded = describeEndedRun as (input: {
  state: unknown;
  stateDirectory: string;
}) => unknown;

const reset = () =>
  Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

// One run of the task: `script` answers each phase call, `signal` is the run's deadline signal, and `publish` runs it
// with writers. Returns what the run threw or returned, the saved record, the phases the runner was called for and the
// report bodies.
async function run(
  script: (phase: string, context: PhaseContext, work: string) => unknown,
  {
    signal,
    publish = false,
    setup = async () => "",
    inspectTaskWorkspace,
  }: {
    signal?: AbortSignal;
    publish?: boolean;
    setup?: (work: string) => Promise<string>;
    // What the run repository's task workspace holds when a phase fails: given, the run has a run repository.
    inspectTaskWorkspace?: (repository: { currentHead: string }) => {
      head: string;
      dirty: boolean;
    };
  } = {},
) {
  let result:
    | {
        state?: Record<string, unknown>;
        error?: unknown;
        saved: Record<string, unknown>;
        phases: string[];
        bodies: string[];
        summary?: unknown;
        events: TrackerEvent[];
      }
    | undefined;
  await environment(async ({ work, stateDirectory }) => {
    const implemented = await setup(work);
    const phases: string[] = [];
    const bodies: string[] = [];
    const events: TrackerEvent[] = [];
    const report = {
      repo: "owner/repo",
      issue: 9,
      reporter: {
        async publish({ body }: { body: string }) {
          bodies.push(body);
          return { status: "published", commentId: 42 };
        },
      },
    };
    const base = options(work, fakeTracker(events), report);
    const settled = await runTask(
      task,
      {
        async run(phase: string, context: PhaseContext) {
          phases.push(phase);
          if (context.baseline) return { result: "passed" };
          return await script(phase, { ...context, head: implemented }, work);
        },
      },
      stateDirectory,
      {
        ...base,
        // Without writers nothing is pushed or opened; the report still goes to the capturing reporter.
        ...(publish ? {} : { publication: undefined }),
        ...(signal ? { signal } : {}),
        ...(inspectTaskWorkspace
          ? {
              inspectTaskWorkspace,
              async initializeRunRepository({
                startingCommit,
                record,
              }: {
                startingCommit: string;
                record: (metadata: Record<string, unknown>) => Promise<unknown>;
              }) {
                await record({
                  version: 1,
                  repositoryPath: "/run/repository",
                  currentHead: startingCommit,
                  status: "initialized",
                });
              },
            }
          : {}),
      },
    ).then(
      (state) => ({ state: state as Record<string, unknown> }),
      (error: unknown) => ({ error }),
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "issue-9.json"), "utf8"),
    ) as Record<string, unknown>;
    result = {
      ...settled,
      saved,
      phases,
      bodies,
      events,
      summary: describeEnded({ state: saved, stateDirectory }),
    };
  });
  return result!;
}

test("a transient fault is retried once inside the run, recorded, and the run completes as one run", async () => {
  let calls = 0;
  const { state, error, saved, phases } = await run(
    (phase, context) => {
      if (phase === "implementation" && ++calls === 1) throw reset();
      if (phase === "implementation")
        return { result: "implemented", head: context.head, ...prText };
      if (phase === "review")
        return {
          result: "reviewed",
          head: context.head,
          reviewedHead: context.head,
        };
      return { result: "passed" };
    },
    { setup: (work) => commit(work, "two\n") },
  );
  assert.equal(error, undefined);
  assert.equal(state?.status, "human-review");
  assert.deepEqual(
    phases.filter((phase) => phase === "implementation"),
    ["implementation", "implementation"],
  );
  const retries = saved.automaticRetries as Record<string, unknown>[];
  assert.equal(retries.length, 1);
  assert.deepEqual(
    { ...retries[0], at: typeof retries[0]?.at },
    { phase: "implementation", attempt: 1, cause: "network", at: "string" },
  );
  // The retry starts no new run: nothing a new run writes (`retryOf`) and no run number above the first.
  assert.equal(saved.retryOf, undefined);
  assert.equal((saved.runNumber as number | undefined) ?? 1, 1);
  const history = saved.history as { phase: string; status: string }[];
  assert.deepEqual(
    history
      .filter((entry) => entry.phase === "implementation")
      .map((entry) => entry.status),
    ["failed", "completed"],
  );
});

test("a second transient fault stops the run failed with the retry named in the report and the summary", async () => {
  const { error, saved, phases, bodies, summary } = await run((phase) => {
    if (phase === "implementation") throw reset();
    return { result: "passed" };
  });
  assert.match((error as Error).message, /ECONNRESET/);
  assert.equal(saved.status, "failed");
  assert.equal(phases.filter((phase) => phase === "implementation").length, 2);
  assert.equal((saved.automaticRetries as unknown[]).length, 1);
  assert.equal(exitCodeOf(readRunOutcome(saved)), 1);
  const [body] = bodies;
  assert.match(text(body, "body"), /retried automatically once/);
  assert.match(text(body, "body"), /network/);
  assert.match(text(body, "body"), /ECONNRESET/);
  const described = summary as {
    status: string;
    error: string;
    automaticRetries: unknown[];
  };
  assert.equal(described.status, "failed");
  assert.match(described.error, /ECONNRESET/);
  assert.equal(described.automaticRetries.length, 1);
});

test("a deterministic fault is not retried and stops with its error", async () => {
  const { error, saved, phases, bodies } = await run((phase) => {
    if (phase === "implementation")
      throw new Error("429 rate limit exceeded (a message, not a code)");
    return { result: "passed" };
  });
  assert.match((error as Error).message, /rate limit/);
  assert.equal(saved.status, "failed");
  assert.equal(phases.filter((phase) => phase === "implementation").length, 1);
  assert.equal(saved.automaticRetries, undefined);
  assert.doesNotMatch(text(bodies[0], "body"), /retried automatically/);
});

test("at most one automatic retry per run, across phases", async () => {
  let implementations = 0;
  const { saved, phases } = await run(
    (phase, context) => {
      if (phase === "implementation" && ++implementations === 1) throw reset();
      if (phase === "implementation")
        return { result: "implemented", head: context.head, ...prText };
      throw reset();
    },
    { setup: (work) => commit(work, "two\n") },
  );
  assert.equal(saved.status, "failed");
  assert.equal(saved.failedPhase, "checks");
  assert.equal(phases.filter((phase) => phase === "implementation").length, 2);
  assert.equal(phases.filter((phase) => phase === "checks").length, 1);
  assert.equal((saved.automaticRetries as unknown[]).length, 1);
});

test("a run past its deadline is not retried", async () => {
  const controller = new AbortController();
  const { saved, phases } = await run(
    (phase) => {
      if (phase === "implementation") {
        controller.abort(new Error("Run exceeded its deadline"));
        throw reset();
      }
      return { result: "passed" };
    },
    { signal: controller.signal },
  );
  assert.equal(saved.status, "failed");
  assert.equal(phases.filter((phase) => phase === "implementation").length, 1);
  assert.equal(saved.automaticRetries, undefined);
});

// The run repository's task workspace is the source of truth for what a failed phase left behind, whatever the thrown
// error carries: a moved head or a dirty worktree is model work, so the phase is not repeated.
for (const [name, after] of [
  [
    "a head that moved off the phase's starting head",
    () => ({ head: "2".repeat(40), dirty: false }),
  ],
  [
    "a dirty worktree",
    (repository: { currentHead: string }) => ({
      head: repository.currentHead,
      dirty: true,
    }),
  ],
] as const)
  test(`a transient fault is not retried after ${name}, though the error carries no commits`, async () => {
    const { saved, phases } = await run(
      (phase) => {
        if (phase === "implementation") throw reset();
        return { result: "passed" };
      },
      { inspectTaskWorkspace: after },
    );
    assert.equal(saved.status, "failed");
    assert.equal(
      phases.filter((phase) => phase === "implementation").length,
      1,
    );
    assert.equal(saved.automaticRetries, undefined);
  });

test("a transient fault is retried when the task workspace is where the phase started", async () => {
  let calls = 0;
  const { saved, phases } = await run(
    (phase) => {
      if (phase === "implementation" && ++calls === 1) throw reset();
      return { result: "passed" };
    },
    {
      inspectTaskWorkspace: (repository) => ({
        head: repository.currentHead,
        dirty: false,
      }),
    },
  );
  assert.equal(phases.filter((phase) => phase === "implementation").length, 2);
  assert.equal((saved.automaticRetries as unknown[]).length, 1);
});

test("a transient fault is not retried when the task workspace cannot be read", async () => {
  const { saved, phases } = await run(
    (phase) => {
      if (phase === "implementation") throw reset();
      return { result: "passed" };
    },
    {
      inspectTaskWorkspace: () => {
        throw new Error("git failed");
      },
    },
  );
  assert.equal(phases.filter((phase) => phase === "implementation").length, 1);
  assert.equal(saved.automaticRetries, undefined);
});

test("a read-only phase after the first GitHub write is retried: only a phase that writes nothing repeats", async () => {
  let implemented = "";
  let reviews = 0;
  const { state, saved, phases, events } = await run(
    (phase) => {
      if (phase === "implementation")
        return { result: "implemented", head: implemented, ...prText };
      if (phase === "checks") return { result: "passed" };
      if (++reviews === 1) throw reset();
      return {
        result: "reviewed",
        reviewedHead: implemented,
        head: implemented,
      };
    },
    {
      publish: true,
      setup: async (work) => {
        implemented = await commit(work, "two\n");
        return implemented;
      },
    },
  );
  assert.equal(state?.status, "human-review");
  assert.equal(phases.filter((phase) => phase === "review").length, 2);
  assert.equal(
    events.filter((event) => event === "create-draft").length,
    1,
    "the draft pull request was opened once, before the retried review",
  );
  const retries = saved.automaticRetries as { phase: string }[];
  assert.equal(retries[0]?.phase, "review");
  assert.ok(fields(saved.publication, "publication"));
});
