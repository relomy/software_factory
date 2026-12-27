// The time and tokens an Explore run's record carries (#1446), read from the posted comment and the printed CLI summary
// of a run driven through `main`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import { readModelCommands } from "./model-commands.ts";
import { parseRunComment } from "./run-comment.ts";
import { writeSession } from "./run-summary-fixtures.ts";
import { tagHostPreparationFailure } from "./sandbox-setup.ts";
import { fields } from "./shape-parsers.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const MINUTE = 60_000;

interface Turn {
  /** Reads a session file as the runner does after a turn, and hands it over as evidence. */
  capture: (path: string) => Promise<unknown>;
  /** The path of a session file in the run's state directory. */
  session: (name: string) => string;
  /** Passes time, which may reach the run's deadline. */
  pass: (milliseconds: number) => void;
}

// Runs Explore with a scripted exploration turn on a mocked clock, and gives what it posted and printed.
async function explore(
  t: TestContext,
  turn: (turn: Turn) => Promise<unknown>,
  {
    setup,
    open = () => {},
  }: {
    setup?: string[];
    open?: (setup: unknown, pass: Turn["pass"]) => unknown;
  } = {},
) {
  const f = await exploreFixture(t);
  const repository = f.args[f.args.indexOf("--repo") + 1];
  assert.ok(repository);
  if (setup) {
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ setup, checks: ["npm test"] }),
    );
    git(repository, "add", ".factory.json");
    git(repository, "commit", "-m", "config");
  }
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const pass = (milliseconds: number) => t.mock.timers.tick(milliseconds);
  f.dependencies.createPhaseRunner = async (_o, _t, _d, _c, commands) => {
    await open(commands, pass);
    return {
      run: async (
        _phase: string,
        request: { captureEvidence: (evidence: unknown) => Promise<unknown> },
      ) =>
        turn({
          capture: async (path) =>
            request.captureEvidence({
              modelCommands: await readModelCommands("claude", path),
            }),
          session: (name) =>
            join(repository, "state", "claude-sessions", `${name}.jsonl`),
          pass,
        }),
      close: async () => {},
    };
  };
  const log = t.mock.method(console, "log", () => {});
  const exitCode = await main(f.args, f.dependencies);
  const printed = String(log.mock.calls.at(-1)?.arguments[0]);
  log.mock.restore();
  const comment = f.published.at(-1);
  assert.ok(comment);
  const { record } = parseRunComment(comment);
  assert.ok(record, comment);
  const summary = fields(JSON.parse(printed), "summary");
  return { exitCode, comment, printed, record, summary };
}

// What `writeSession` writes as usage: one message, its peak context the whole prompt.
const TOKENS = {
  input: 10,
  output: 20,
  cacheRead: 30,
  cacheWrite: 40,
  peakContext: 80,
};
const phase = (seconds: number | null) => [
  { name: "exploration", attempt: 1, seconds },
];
const cost = (tokens: typeof TOKENS | "not-reported") => ({
  run: tokens,
  phases: [{ name: "exploration", attempt: 1, tokens }],
});

test("the posted Explore comment and the CLI summary carry the exploration's seconds and tokens", async (t) => {
  const run = await explore(t, async ({ capture, session, pass }) => {
    await writeSession(session("a"));
    pass(90_000);
    await capture(session("a"));
    return structuredClone(report);
  });
  assert.equal(run.exitCode, 0);
  assert.deepEqual(run.record.phases, phase(90));
  assert.deepEqual(run.record.cost, cost(TOKENS));
  assert.equal(run.record.schema, 2);
  assert.deepEqual(run.summary.runRecord, run.record);
  assert.match(
    run.comment,
    /<summary>Run<\/summary>[^<]*\nTokens: 80 in \(30 cached\) · 20 out · peak context 80\n/u,
  );
});

test("no command text or session path of an Explore run reaches its comment or CLI summary", async (t) => {
  const run = await explore(t, async ({ capture, session }) => {
    const path = session("secret-session");
    await writeSession(path);
    await appendFile(
      path,
      `${JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "secret-command" } }] } })}\n`,
    );
    await capture(path);
    return structuredClone(report);
  });
  assert.deepEqual(run.record.cost, cost(TOKENS));
  for (const text of [run.comment, run.printed])
    assert.doesNotMatch(text, /secret-command|secret-session/u);
});

test("a resumed turn that reads its session file again is counted once, and a second session is added", async (t) => {
  const run = await explore(t, async ({ capture, session }) => {
    await writeSession(session("a"));
    await capture(session("a"));
    await capture(session("a"));
    await writeSession(session("b"), { reads: 1, exit: 0, output: 5 });
    await capture(session("b"));
    return structuredClone(report);
  });
  assert.deepEqual(
    run.record.cost,
    cost({
      input: 20,
      output: 25,
      cacheRead: 60,
      cacheWrite: 80,
      peakContext: 80,
    }),
  );
});

const UNREPORTED: [string, (turn: Turn) => Promise<unknown>][] = [
  ["no session", async () => {}],
  ["a missing session", ({ capture, session }) => capture(session("none"))],
  [
    "a session read in part",
    async ({ capture, session }) => {
      await writeSession(session("a"));
      await appendFile(session("a"), "{not json\n");
      await capture(session("a"));
    },
  ],
  [
    "one session with usage and one without",
    async ({ capture, session }) => {
      await writeSession(session("a"));
      await capture(session("a"));
      await writeSession(session("b"));
      await writeFile(session("b"), "{}\n");
      await capture(session("b"));
    },
  ],
];

for (const [name, sessions] of UNREPORTED)
  test(`an Explore run with ${name} reports no tokens, never zero`, async (t) => {
    const run = await explore(t, async (turn) => {
      await sessions(turn);
      return structuredClone(report);
    });
    assert.deepEqual(run.record.cost, cost("not-reported"));
    assert.deepEqual(run.summary.runRecord, run.record);
    assert.match(run.comment, /\nTokens: not reported\n/u);
  });

test("an Explore run ended by its deadline carries its seconds and the tokens of the sessions it read", async (t) => {
  const run = await explore(t, async ({ capture, session, pass }) => {
    await writeSession(session("a"));
    await capture(session("a"));
    pass(30 * MINUTE);
    return new Promise(() => {});
  });
  assert.equal(run.exitCode, 1);
  assert.equal(run.record.explore?.terminationReason, "deadline");
  assert.deepEqual(run.record.phases, phase(1800));
  assert.deepEqual(run.record.cost, cost(TOKENS));
  assert.deepEqual(run.summary.runRecord, run.record);
});

test("a session read after the deadline ended the exploration changes neither record", async (t) => {
  let late: Promise<unknown> | undefined;
  const run = await explore(t, async ({ capture, session, pass }) => {
    await writeSession(session("a"));
    pass(30 * MINUTE);
    // Lets the run see its deadline first.
    await new Promise((resolve) => setImmediate(resolve));
    late = capture(session("a"));
    await late;
    return new Promise(() => {});
  });
  assert.ok(late, "the turn reached its late session read");
  await late;
  assert.deepEqual(run.record.cost, cost("not-reported"));
  assert.deepEqual(run.summary.runRecord, run.record);
});

test("an Explore run whose deadline passes while its workspace is set up carries its seconds", async (t) => {
  const run = await explore(t, async () => report, {
    open: (_setup, pass) => {
      pass(30 * MINUTE);
      return new Promise(() => {});
    },
  });
  assert.equal(run.record.explore?.terminationReason, "deadline");
  assert.deepEqual(run.record.phases, phase(1800));
  assert.deepEqual(run.record.cost, cost("not-reported"));
});

test("an Explore run that starts over without setup counts the time from its first start", async (t) => {
  const run = await explore(
    t,
    async ({ pass }) => {
      pass(MINUTE);
      return structuredClone(report);
    },
    {
      setup: ["uv sync --locked"],
      open: (commands, pass) => {
        if (!Array.isArray(commands) || !commands.length) return;
        pass(MINUTE);
        throw tagHostPreparationFailure(new Error("no cache"));
      },
    },
  );
  assert.equal(run.exitCode, 0);
  assert.deepEqual(run.record.phases, phase(120));
});
