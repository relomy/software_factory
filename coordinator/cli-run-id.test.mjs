// The coordinator run id printed in the ended-run output (the line the factory workflow's Actions summary greps)
// identifies the execution that just ended: the same id recorded for it in the saved state and in its lifecycle
// diagnostics, never a lookup through mutable status.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
import { main } from "./cli.mjs";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { describeEndedRun } from "./cli-output.mjs";
import { withExploreFixture } from "./explore-activity-fixtures.mjs";
import { runExploreCommand } from "./explore.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withSource(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-run-id-")));
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] })
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ id: "task-one", request: "Do it.", input: { head } })
    );
    const stateDir = join(root, "state");
    await body({
      root,
      taskPath,
      stateDir,
      args: (...extra) => [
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

async function capture(args, deps, call = main) {
  const lines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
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
  createPhaseRunner: () => ({
    async run(phase, context) {
      if (phase === "implementation")
        return { result: "implemented", head: context.currentHead };
      if (phase === "checks") return { result: "passed" };
      return { result: "approved", reviewedHead: context.currentHead };
    },
  }),
};

// Implementation succeeds but the checks stay red, so the saved run is recoverable with --resume-checks.
const redChecks = {
  createPhaseRunner: () => ({
    async run(phase, context) {
      if (phase === "implementation")
        return { result: "implemented", head: context.currentHead };
      return { result: "failed", findings: ["red"] };
    },
  }),
};

const lifecycleRunIds = async (stateDir, taskId) =>
  (
    await readFile(
      join(stateDir, "diagnostics", taskId, "coordinator-lifecycle.jsonl"),
      "utf8"
    )
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).runId);

// The line the factory workflow's `grep -E '"(runId|taskId)"'` matches.
const WORKFLOW_PATTERN = /"(runId|taskId)"/u;

test("run prints the runId of the execution that ended, matching its saved state and diagnostics", () =>
  withSource(async ({ stateDir, args }) => {
    const out = await capture(args(), approving);
    assert.equal(out.code, 0, out.err.join("\n"));
    const printed = JSON.parse(out.out[0]);
    const state = JSON.parse(
      await readFile(join(stateDir, "task-one.json"), "utf8")
    );
    const recorded = await lifecycleRunIds(stateDir, "task-one");
    assert.match(printed.runId, /^[0-9a-f-]{36}$/u);
    // The one execution: linked in the state and the only id its diagnostics record.
    assert.deepEqual(state.diagnosticsRunIds, [printed.runId]);
    assert.deepEqual([...new Set(recorded)], [printed.runId]);
    // The workflow's grep finds both ids in the printed JSON.
    const matching = out.out[0]
      .split("\n")
      .filter((line) => WORKFLOW_PATTERN.test(line));
    assert.deepEqual(matching.slice(0, 2), [
      '  "taskId": "task-one",',
      `  "runId": "${printed.runId}",`,
    ]);
  }));

test("a second execution of the same task prints its own runId, not the first execution's", () =>
  withSource(async ({ stateDir, args }) => {
    const first = JSON.parse((await capture(args(), redChecks)).out[0]);
    // Recovery of the saved run is a new execution with a new diagnostics id.
    const second = JSON.parse(
      (await capture(args("--resume-checks"), redChecks)).out[0]
    );
    const state = JSON.parse(
      await readFile(join(stateDir, "task-one.json"), "utf8")
    );
    assert.notEqual(second.runId, first.runId);
    assert.deepEqual(state.diagnosticsRunIds, [first.runId, second.runId]);
    assert.equal(second.runId, state.diagnosticsRunIds.at(-1));
    assert.equal(
      (await lifecycleRunIds(stateDir, "task-one")).at(-1),
      second.runId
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
      })
    );
    const argv = args();
    argv[argv.indexOf("--task") + 1] = join(root, "unknown-head.json");
    const out = await capture(argv, approving);
    assert.match(out.thrown.message, /Task head/u);
    assert.deepEqual(out.out, []);
    assert.equal(
      await readdir(stateDir).then(
        (names) => names.includes("diagnostics"),
        () => false
      ),
      false
    );
  }));

test("describeEndedRun reports the runId it is given, and fabricates none when it is given none", () => {
  const state = { taskId: "task-one", status: "needs-human", history: [] };
  assert.equal(
    describeEndedRun({ state, stateDirectory: "/state", runId: "run-1" }).runId,
    "run-1"
  );
  assert.equal(
    "runId" in describeEndedRun({ state, stateDirectory: "/state" }),
    false
  );
});

test("explore prints the runId of its execution, matching its saved state and diagnostics", () =>
  withExploreFixture(async (fixture) => {
    const seams = fixture.seams();
    const out = await fixture.run(fixture.args().slice(1), seams.dependencies, {
      call: runExploreCommand,
    });
    assert.equal(out.code, 0, out.err.join("\n"));
    const printed = JSON.parse(out.out.at(-1));
    const state = await fixture.savedExplore();
    assert.equal(printed.runId, state.runId);
    assert.match(printed.runId, /^explore-[0-9a-f-]+$/u);
    assert.deepEqual(
      [...new Set(await lifecycleRunIds(fixture.canonical, printed.taskId))],
      [printed.runId]
    );
    assert.equal(
      out.out
        .at(-1)
        .split("\n")
        .some((line) => line === `  "runId": "${printed.runId}",`),
      true
    );
  }));

test("a run that fails after its record is linked still prints that execution's saved outcome with its own runId", () =>
  withSource(async ({ stateDir, args }) => {
    const throwing = {
      createPhaseRunner: () => ({
        async run() {
          throw new Error("model exploded");
        },
      }),
    };
    const out = await capture(args(), throwing);
    assert.equal(out.code, 1);
    const printed = JSON.parse(out.out[0]);
    const state = JSON.parse(
      await readFile(join(stateDir, "task-one.json"), "utf8")
    );
    assert.equal(printed.status, "failed");
    assert.match(printed.error, /model exploded/u);
    assert.deepEqual(state.diagnosticsRunIds, [printed.runId]);
  }));

test("a duplicate run of a task with a saved record is refused with no summary, no runId and the record untouched", () =>
  withSource(async ({ stateDir, args }) => {
    const first = await capture(args(), approving);
    assert.equal(first.code, 0, first.err.join("\n"));
    const before = await readFile(join(stateDir, "task-one.json"));
    const second = await capture(args(), approving);
    assert.match(second.thrown.message, /already has a state record/u);
    assert.deepEqual(second.out, []);
    assert.deepEqual(await readFile(join(stateDir, "task-one.json")), before);
  }));
