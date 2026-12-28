// The coordinator run id printed in the ended-run output (the line the factory workflow's Actions summary greps)
// identifies the execution that just ended: the same id recorded for it in the saved state and in its lifecycle
// diagnostics, never a lookup through mutable status.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import type { MainDeps } from "./cli-config-fixtures.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import { describeEndedRun } from "./cli-output.ts";
import { withExploreFixture } from "./explore-activity-typed-fixtures.ts";
import { runExploreCommand } from "./explore.ts";
import {
  isRecord,
  readJson,
  readJsonLines,
} from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

interface Source {
  root: string;
  taskPath: string;
  stateDir: string;
  args: (...extra: string[]) => string[];
}

// One saved or printed JSON document, which every test here reads as a record.
const record = (text: string | undefined): Record<string, unknown> => {
  assert.ok(text !== undefined);
  const value = readJson(text);
  assert.ok(isRecord(value));
  return value;
};

const text = (value: unknown): string => {
  assert.equal(typeof value, "string");
  return String(value);
};

async function withSource(body: (source: Source) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-run-id-")));
  try {
    const source = createScratchRepo(join(root, "source"));
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] }),
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ id: "task-one", request: "Do it.", input: { head } }),
    );
    const stateDir = join(root, "state");
    await body({
      root,
      taskPath,
      stateDir,
      args: (...extra: string[]) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--state-dir",
        stateDir,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        join(root, "codex"),
        "--branch",
        "factory/task-one",
        ...extra,
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function capture(args: string[], deps: MainDeps, call = main) {
  const lines: {
    out: string[];
    err: string[];
    code?: number;
    thrown?: unknown;
  } = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts: unknown[]) => lines.out.push(parts.join(" "));
  console.error = (...parts: unknown[]) => lines.err.push(parts.join(" "));
  try {
    lines.code = await call(args, { coordinatorIdentity, ...deps });
  } catch (thrown) {
    lines.thrown = thrown;
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

const approving = {
  createPhaseRunner: async () => ({
    async run(phase: string, context: { currentHead: string }) {
      if (phase === "implementation")
        return { result: "implemented", head: context.currentHead };
      if (phase === "checks") return { result: "passed" };
      return { result: "reviewed", reviewedHead: context.currentHead };
    },
  }),
};

// Implementation succeeds but the checks stay red, so the saved run is recoverable with --resume-checks.
const redChecks = {
  createPhaseRunner: async () => ({
    async run(phase: string, context: { currentHead: string }) {
      if (phase === "implementation")
        return { result: "implemented", head: context.currentHead };
      return { result: "failed", findings: ["red"] };
    },
  }),
};

const lifecycleRunIds = async (stateDir: string, taskId: unknown) =>
  readJsonLines(
    await readFile(
      join(
        stateDir,
        "diagnostics",
        String(taskId),
        "coordinator-lifecycle.jsonl",
      ),
      "utf8",
    ),
  ).map((line) => {
    assert.ok(isRecord(line), "a lifecycle line is a record");
    return line.runId;
  });

test("lifecycleRunIds rejects a lifecycle line that is not a record", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "factory-run-id-lines-"));
  try {
    const directory = join(stateDir, "diagnostics", "task-one");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "coordinator-lifecycle.jsonl"),
      '{"runId":"a"}\nnull\n{"runId":"a"}\n',
    );
    await assert.rejects(lifecycleRunIds(stateDir, "task-one"), /record/u);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

// The line the factory workflow's `grep -E '"(runId|taskId)"'` matches.
const WORKFLOW_PATTERN = /"(runId|taskId)"/u;

test("run prints the runId of the execution that ended, matching its saved state and diagnostics", () =>
  withSource(async ({ stateDir, args }) => {
    const out = await capture(args(), approving);
    assert.equal(out.code, 0, out.err.join("\n"));
    const printed = record(out.out[0]);
    const state = record(
      await readFile(join(stateDir, "task-one.json"), "utf8"),
    );
    const recorded = await lifecycleRunIds(stateDir, "task-one");
    assert.match(text(printed.runId), /^[0-9a-f-]{36}$/u);
    // The one execution: linked in the state and the only id its diagnostics record.
    assert.deepEqual(state.diagnosticsRunIds, [printed.runId]);
    assert.deepEqual([...new Set(recorded)], [printed.runId]);
    // The workflow's grep finds both ids in the printed JSON.
    const matching = text(out.out[0])
      .split("\n")
      .filter((line) => WORKFLOW_PATTERN.test(line));
    assert.deepEqual(matching.slice(0, 2), [
      '  "taskId": "task-one",',
      `  "runId": "${printed.runId}",`,
    ]);
  }));

test("a second execution of the same task prints its own runId, not the first execution's", () =>
  withSource(async ({ stateDir, args }) => {
    const first = record((await capture(args(), redChecks)).out[0]);
    // Recovery of the saved run is a new execution with a new diagnostics id.
    const second = record(
      (await capture(args("--resume-checks"), redChecks)).out[0],
    );
    const state = record(
      await readFile(join(stateDir, "task-one.json"), "utf8"),
    );
    assert.notEqual(second.runId, first.runId);
    assert.deepEqual(state.diagnosticsRunIds, [first.runId, second.runId]);
    assert.ok(Array.isArray(state.diagnosticsRunIds));
    assert.equal(second.runId, state.diagnosticsRunIds.at(-1));
    assert.equal(
      (await lifecycleRunIds(stateDir, "task-one")).at(-1),
      second.runId,
    );
  }));

test("a refusal before any run id is allocated stays an explained refusal with no runId", () =>
  withSource(async ({ root, stateDir, args }) => {
    await writeFile(
      join(root, "unknown-head.json"),
      JSON.stringify({
        id: "task-two",
        request: "Do it.",
        input: { head: "f".repeat(40) },
      }),
    );
    const argv = args();
    argv[argv.indexOf("--task") + 1] = join(root, "unknown-head.json");
    const out = await capture(argv, approving);
    assert.ok(out.thrown instanceof Error);
    assert.match(out.thrown.message, /Task head/u);
    assert.deepEqual(out.out, []);
    assert.equal(
      await readdir(stateDir).then(
        (names) => names.includes("diagnostics"),
        () => false,
      ),
      false,
    );
  }));

test("describeEndedRun reports the runId it is given, and fabricates none when it is given none", () => {
  const state = { taskId: "task-one", status: "needs-human", history: [] };
  assert.equal(
    describeEndedRun({ state, stateDirectory: "/state", runId: "run-1" }).runId,
    "run-1",
  );
  assert.equal(
    "runId" in describeEndedRun({ state, stateDirectory: "/state" }),
    false,
  );
});

test("explore prints the runId of its execution, matching its saved state and diagnostics", () =>
  withExploreFixture(async (fixture) => {
    const seams = fixture.seams();
    const out = await fixture.run(fixture.args().slice(1), seams.dependencies, {
      call: runExploreCommand,
    });
    assert.equal(out.code, 0, out.err.join("\n"));
    const printed = record(out.out.at(-1));
    const state = await fixture.savedExplore();
    assert.equal(printed.runId, state.runId);
    assert.match(text(printed.runId), /^explore-[0-9a-f-]+$/u);
    assert.deepEqual(
      [...new Set(await lifecycleRunIds(fixture.canonical, printed.taskId))],
      [printed.runId],
    );
    assert.equal(
      text(out.out.at(-1))
        .split("\n")
        .some((line) => line === `  "runId": "${printed.runId}",`),
      true,
    );
  }));

test("a run that fails after its record is linked still prints that execution's saved outcome with its own runId", () =>
  withSource(async ({ stateDir, args }) => {
    const throwing = {
      createPhaseRunner: async () => ({
        async run() {
          throw new Error("model exploded");
        },
      }),
    };
    const out = await capture(args(), throwing);
    assert.equal(out.code, 1);
    const printed = record(out.out[0]);
    const state = record(
      await readFile(join(stateDir, "task-one.json"), "utf8"),
    );
    assert.equal(printed.status, "failed");
    assert.match(text(printed.error), /model exploded/u);
    assert.deepEqual(state.diagnosticsRunIds, [printed.runId]);
  }));

test("a duplicate run of a task with a saved record is refused with no summary, no runId and the record untouched", () =>
  withSource(async ({ stateDir, args }) => {
    const first = await capture(args(), approving);
    assert.equal(first.code, 0, first.err.join("\n"));
    const before = await readFile(join(stateDir, "task-one.json"));
    const second = await capture(args(), approving);
    assert.ok(second.thrown instanceof Error);
    assert.match(second.thrown.message, /already has a state record/u);
    assert.deepEqual(second.out, []);
    assert.deepEqual(await readFile(join(stateDir, "task-one.json")), before);
  }));
