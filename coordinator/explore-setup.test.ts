// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import {
  REVIEW,
  REVIEW_FOOTER,
  requestFixture,
} from "./explore-candidate-fixtures.ts";
import { exploreFixture, type ExploreFixture } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.mjs";
import { fields, list } from "./shape-parsers.ts";
import { resultShapeError } from "./result-shape.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

type Config = Record<string, unknown> | string | undefined;
interface Created {
  checks: unknown;
  setup: string[];
}
interface RunContext {
  readyForFirstTurn?: () => Promise<void>;
}

// The result the run saved for its one phase: what the report was rendered from.
async function savedResult(f: ExploreFixture) {
  const { runId } = await f.saved();
  const path = join(f.args[2]!, "state", `${runId}.json`);
  const record = fields(JSON.parse(await readFile(path, "utf8")), "state");
  const [step] = list(record.history, "history", fields);
  return fields(step!.result, "result");
}

async function commitConfig(f: ExploreFixture, config: Config) {
  const repository = f.args[f.args.indexOf("--repo") + 1]!;
  if (config === undefined) return;
  await writeFile(
    join(repository, ".factory.json"),
    typeof config === "string" ? config : JSON.stringify(config),
  );
  git(repository, "add", ".factory.json");
  git(repository, "commit", "-m", "config");
}

// Replaces the fixture's runner with one recording what it is created with and how it is closed. `runs` decides what
// each run does, given the setup the runner was created with.
function recordRunners(
  f: ExploreFixture,
  runs: (setup: string[], context: RunContext) => Promise<unknown>,
  { reportsReadiness = false } = {},
) {
  const created: Created[] = [];
  const events: unknown[] = [];
  f.dependencies.createPhaseRunner = async (
    _options,
    _task,
    _directory,
    checks,
    setup,
  ) => {
    created.push({ checks, setup: setup as string[] });
    events.push("created");
    return {
      ...(reportsReadiness ? { reportsReadiness } : {}),
      async run(_phase: string, context: RunContext) {
        return runs(setup as string[], context);
      },
      async close(options?: unknown) {
        events.push({ closed: options });
      },
    } as never;
  };
  return { created, events };
}

// The Explore fixture over a target whose `.factory.json` at its head holds `config`.
async function setupFixture(
  t: TestContext,
  config: Config,
  runs: (setup: string[], context: RunContext) => Promise<unknown>,
  options?: { reportsReadiness?: boolean },
) {
  const f = await exploreFixture(t);
  await commitConfig(f, config);
  return { f, ...recordRunners(f, runs, options) };
}

const failing = (setup: string[]) =>
  setup.length
    ? Object.assign(new Error("Setup command failed"), {
        setupFailure: { command: "uv sync --locked", exitCode: 1, output: "" },
      })
    : undefined;

test("Explore hands the target's setup commands, and no checks, to the runner", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async () => report,
  );
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(created, [{ checks: [], setup: ["uv sync --locked"] }]);
});

test("a failing setup ends in a completed report that names it, not a failed run", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async (setup) => {
      const error = failing(setup);
      if (error) throw error;
      return structuredClone(report);
    },
  );
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(
    created.map(({ setup }) => setup),
    [["uv sync --locked"], []],
  );
  assert.equal(f.published.length, 1);
  const body = f.published[0]!;
  assert.match(body, /setup failed/);
  assert.match(body, /setup exited with code 1: uv sync --locked/);
  assert.match(body, /Checks for the operator/);
  const state = await f.saved();
  assert.equal(state.terminationReason, "normal");
  assert.equal(state.publication.status, "published");
});

test("setup runs before any model turn, and the failed runner is discarded before the retry", async (t) => {
  const f = await exploreFixture(t);
  await commitConfig(f, { setup: ["uv sync --locked"], checks: ["x"] });
  let turnsAtRetry: unknown;
  const { created, events } = recordRunners(f, async (setup) => {
    const error = failing(setup);
    if (error) throw error;
    const state = await f.saved();
    turnsAtRetry = {
      evidence: state.evidence,
      history: (state as { history?: unknown[] }).history,
      continuations: (state as { continuations?: unknown[] }).continuations,
    };
    return structuredClone(report);
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.equal(created.length, 2);
  // The setup failure came before any model turn: nothing was recorded when the retry began.
  assert.deepEqual(turnsAtRetry, {
    evidence: undefined,
    history: [],
    continuations: undefined,
  });
  // The first runner, and with it its task workspace, is discarded before the second opens.
  assert.deepEqual(events, [
    "created",
    { closed: { discard: true } },
    "created",
    { closed: { discard: false } },
  ]);
});

test("an error that is not a setup failure still fails the run", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async () => {
      throw new Error("model crashed");
    },
  );
  assert.notEqual(await main(f.args, f.dependencies), 0);
  assert.equal(created.length, 1);
});

test("a host preparation failure before the first turn degrades to reading only, without its details", async (t) => {
  const { f, created, events } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async (setup) => {
      if (setup.length)
        throw new Error(
          "git fetch /Users/someone/private/dfs-common failed: token ghp_secret rejected",
        );
      return structuredClone(report);
    },
    { reportsReadiness: true },
  );
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(
    created.map(({ setup }) => setup),
    [["uv sync --locked"], []],
  );
  assert.deepEqual(events[1], { closed: { discard: true } });
  const body = f.published[0]!;
  assert.match(body, /host could not prepare the target's setup inputs/);
  assert.doesNotMatch(body, /someone|ghp_|private|dfs-common/);
  assert.equal((await f.saved()).terminationReason, "normal");
});

test("an error after the runner reported readiness is not a preparation failure", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async (_setup, context) => {
      await context.readyForFirstTurn?.();
      throw new Error("model crashed");
    },
    { reportsReadiness: true },
  );
  assert.notEqual(await main(f.args, f.dependencies), 0);
  assert.equal(created.length, 1);
});

test("an interrupt during setup still ends the run", async (t) => {
  const { f, created } = await setupFixture(
    t,
    { setup: ["uv sync --locked"], checks: ["npm test"] },
    async (setup) => {
      process.emit("SIGINT");
      throw failing(setup);
    },
  );
  assert.notEqual(await main(f.args, f.dependencies), 0);
  assert.equal(created.length, 1);
});

for (const [name, config] of [
  ["malformed JSON", '{ "setup": ["echo SECRET-TEXT"'],
  ["an unknown field", { setup: ["echo a"], checks: ["x"], bogus: 1 }],
  ["invalid checks", { setup: ["echo a"], checks: "x" }],
] as const) {
  test(`a config that is ${name} reads only and names the config problem, without its contents`, async (t) => {
    const { f, created } = await setupFixture(t, config, async () =>
      structuredClone(report),
    );
    assert.equal(await main(f.args, f.dependencies), 0);
    assert.deepEqual(created, [{ checks: [], setup: [] }]);
    const body = f.published[0]!;
    assert.match(body, /\.factory\.json could not be used/);
    assert.doesNotMatch(body, /SECRET-TEXT|echo a|bogus/);
    assert.equal((await f.saved()).terminationReason, "normal");
  });
}

test("a target without setup behaves as before, with no limitation added", async (t) => {
  for (const config of [undefined, { checks: ["npm test"] }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    const { f, created } = await setupFixture(t, config, async () =>
      structuredClone(report),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    assert.equal(await main(f.args, f.dependencies), 0);
    assert.deepEqual(created, [{ checks: [], setup: [] }]);
    assert.doesNotMatch(f.published[0]!, /setup|\.factory\.json/i);
  }
});

test("an architecture review keeps the setup note, and no lead fields", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  await commitConfig(f, { setup: ["uv sync --locked"], checks: ["x"] });
  recordRunners(f, async (setup) => {
    const error = failing(setup);
    if (error) throw error;
    return structuredClone(REVIEW);
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  const body = f.published[0]!;
  assert.match(body, /setup exited with code 1: uv sync --locked/);
  assert.doesNotMatch(body, /Checks for the operator/);
  const step = await savedResult(f);
  assert.equal(
    resultShapeError("exploration", step, {
      architectureReview: true,
    }),
    undefined,
  );
});

test("the setup note keeps the saved result within the schema, even with a long command and a full checks list", async (t) => {
  const command = `uv sync ${"x".repeat(3000)}`;
  const full = Array.from({ length: 10 }, (_, at) => ({
    kind: "host-command",
    command: `c${at}`,
    settles: "s",
    question: "q",
  }));
  for (const checksNotRun of [[], full]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    const { f } = await setupFixture(
      t,
      { setup: [command], checks: ["x"] },
      async (setup) => {
        const error = failing(setup);
        if (error) throw error;
        return { ...structuredClone(report), checksNotRun };
      },
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    assert.equal(await main(f.args, f.dependencies), 0);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case is its own fixture.
    const step = await savedResult(f);
    assert.equal(resultShapeError("exploration", step), undefined);
  }
});
