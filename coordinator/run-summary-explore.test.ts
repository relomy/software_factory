// The run summary of an Explore run: its one `explore` entry, finished or not (#1094).
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { exploreFixture } from "./explore-fixtures.ts";
import { readModelCommands } from "./model-commands.ts";
import { report } from "./fixtures/explore.mjs";
import {
  countRevisionResolutions,
  dropped,
  phaseAt,
  readSummary,
  writeSession,
} from "./run-summary-fixtures.ts";

test("an Explore run writes a private entry for the explore phase, its result as submitted", async (t) => {
  const f = await exploreFixture(t);
  const directory = join(f.args[2]!, "state");
  // The normalizer drops `candidates` from a result that is not an architecture review.
  const submitted = { ...report, candidates: [dropped] };
  f.dependencies.createPhaseRunner = async () =>
    ({
      run: async (
        _phase: string,
        request: { captureEvidence: (evidence: unknown) => Promise<unknown> },
      ) => {
        const session = join(directory, "claude-sessions", "e.jsonl");
        await writeSession(session, {
          reads: 1,
          exit: 2,
          output: 20,
          attempts: [{ input: { report: submitted } }],
        });
        await request.captureEvidence({
          modelCommands: await readModelCommands("claude", session),
        });
        return structuredClone(submitted);
      },
      close: async () => {},
    }) as never;
  const { main } = await import("./cli.ts");
  assert.equal(await main(f.args, f.dependencies), 0);
  const { runId } = await f.saved();
  const diagnostics = join(directory, "diagnostics", runId);
  const path = join(diagnostics, `run-summary-${runId}.json`);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const summary = await readSummary(path);
  assert.equal(summary.runId, runId);
  assert.equal(summary.phases.length, 1);
  const entry = phaseAt(summary, 0);
  assert.equal(entry.kind, "explore");
  assert.equal(entry.incomplete, false);
  assert.equal(entry.toolCalls?.Bash, 1);
  assert.equal(entry.modelCommands[0]!.commands[0]!.exitCode, 2);
  assert.equal(entry.usage.output, 20);
  assert.deepEqual(
    entry.submissions.available && entry.submissions.attempts[0]!.submitted,
    { report: submitted },
  );
  assert.deepEqual(entry.sessions, [
    join("..", "..", "claude-sessions", "e.jsonl"),
  ]);
  assert.equal(summary.outcome?.terminationReason, "normal");
});

test("an Explore run whose model fails writes the explore phase as an incomplete entry", async (t) => {
  const f = await exploreFixture(t);
  f.dependencies.createPhaseRunner = async () =>
    ({
      run: async () => {
        throw new Error("model crashed");
      },
      close: async () => {},
    }) as never;
  const { main } = await import("./cli.ts");
  assert.equal(await main(f.args, f.dependencies), 1);
  const { runId } = await f.saved();
  const summary = await readSummary(
    join(
      f.args[2]!,
      "state",
      "diagnostics",
      runId,
      `run-summary-${runId}.json`,
    ),
  );
  assert.equal(summary.phases.length, 1);
  assert.equal(phaseAt(summary, 0).kind, "explore");
  assert.equal(phaseAt(summary, 0).incomplete, true);
  assert.equal(summary.outcome?.terminationReason, "execution-failure");
});

test("an Explore run aborted by its deadline writes the explore phase as an incomplete entry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  f.dependencies.createPhaseRunner = async () =>
    ({
      run() {
        entered();
        return new Promise(() => {});
      },
      close: async () => {},
    }) as never;
  const { main } = await import("./cli.ts");
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  const { runId } = await f.saved();
  const summary = await readSummary(
    join(
      f.args[2]!,
      "state",
      "diagnostics",
      runId,
      `run-summary-${runId}.json`,
    ),
  );
  assert.equal(summary.phases.length, 1);
  assert.equal(phaseAt(summary, 0).incomplete, true);
  assert.equal(summary.outcome?.terminationReason, "deadline");
});

test("an Explore run resolves the coordinator revision once, and the summary reuses it", async (t) => {
  const f = await exploreFixture(t);
  const root = await mkdtemp(join(f.args[2]!, "spy-"));
  f.dependencies.createPhaseRunner = async () =>
    ({ run: async () => report, close: async () => {} }) as never;
  const { main } = await import("./cli.ts");
  const resolutions = await countRevisionResolutions(root, async () => {
    assert.equal(await main(f.args, f.dependencies), 0);
  });
  assert.equal(resolutions, 1);
});
