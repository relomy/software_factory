// A failed model invocation through the CLI seam: the real phase runner over a scripted fake agent. The bounded
// model output reaches the saved state's `error`, the issue report and the `run-error` lifecycle record.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.mjs";
import { main } from "./cli.mjs";
import { ERROR_EXCERPT_LIMIT } from "./error-output.mjs";
import { buildRunReport } from "./report.mjs";
import { retryProblem } from "./retry.mjs";

const USAGE = "You have reached your usage limit";
const BANNER = "codex exited with code 1:\nReading prompt from stdin...\n";
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function withFixture(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-mf-")));
  const home = process.env.HOME;
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    process.env.HOME = join(root, "home");
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await body({ source, codexHome, canonical });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

// The real runner, its sandbox replaced by `agent`. Everything is bound to the engine's own run repository.
function failingRunnerFactory(agent, cleanups) {
  return async (options, task, stateDirectory) => {
    const harness = await agentPhaseHarness(agent, {
      task: { ...task, input: { head: "1".repeat(40) } },
      modelSelection: options.modelSelection,
      model: options.model,
      diagnosticsDirectory: join(stateDirectory, "diagnostics", task.id),
    });
    cleanups.push(harness.cleanup);
    delete harness.runner.writeDiagnostic;
    harness.runner.adoptRunRepository = () => {};
    return {
      run: (phase, context) => {
        harness.runner.readHead = async () => context.currentHead;
        return harness.runner.run(phase, context);
      },
    };
  };
}

async function failedRun(agent, fixture) {
  const cleanups = [];
  const lines = [];
  const { log, error } = console;
  console.log = (...parts) => lines.push(parts.join(" "));
  console.error = () => {};
  try {
    await main(
      [
        "run",
        "--issue",
        "7",
        "--no-writers",
        "--repo",
        fixture.source,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        fixture.codexHome,
      ],
      {
        fetchIssue: async () => ({
          title: "Add it",
          body: "Please",
          comments: [],
        }),
        createPhaseRunner: failingRunnerFactory(agent, cleanups),
      }
    ).catch(() => {});
  } finally {
    console.log = log;
    console.error = error;
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  }
  const state = JSON.parse(
    await readFile(
      join(fixture.canonical, "github-o-r-issue-7-dry.json"),
      "utf8"
    )
  );
  const diagnosticsDirectory = join(
    fixture.canonical,
    "diagnostics",
    "github-o-r-issue-7-dry"
  );
  const lifecycle = (
    await readFile(
      join(diagnosticsDirectory, "coordinator-lifecycle.jsonl"),
      "utf8"
    )
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return {
    state,
    report: buildRunReport(state),
    runError: lifecycle.find(({ event }) => event === "run-error"),
    diagnostics: await readdir(diagnosticsDirectory),
    diagnosticsDirectory,
  };
}

test("the usage-limit text reaches the saved error, the report and the run-error record, and a diagnostics file", () =>
  withFixture(async (fixture) => {
    const run = await failedRun(async (options) => {
      options.logging.onAgentStreamEvent({
        type: "raw",
        line: JSON.stringify({
          type: "error",
          error: { data: { message: USAGE } },
        }),
      });
      throw new Error(BANNER);
    }, fixture);
    assert.equal(run.state.status, "failed");
    for (const surface of [run.state.error, run.report, run.runError.message]) {
      assert.match(surface, new RegExp(USAGE, "u"));
      assert.match(surface, /Reading prompt from stdin/u);
    }
    const file = run.diagnostics.find((name) =>
      name.endsWith("-model-error.txt")
    );
    assert.ok(file);
    assert.match(
      await readFile(join(run.diagnosticsDirectory, file), "utf8"),
      new RegExp(USAGE, "u")
    );
  }));

test("output over 4000 characters is bounded on every surface and keeps its end", () =>
  withFixture(async (fixture) => {
    const ending = "usage limit reached at the end";
    const run = await failedRun(async (options) => {
      options.logging.onAgentStreamEvent({
        type: "raw",
        line: JSON.stringify({
          type: "turn.failed",
          message: `${"x".repeat(6000)}${ending}`,
        }),
      });
      throw new Error(BANNER);
    }, fixture);
    for (const surface of [run.state.error, run.runError.message]) {
      assert.ok(surface.length <= ERROR_EXCERPT_LIMIT);
      assert.ok(surface.trimEnd().endsWith(ending));
    }
    assert.ok(run.report.includes(ending));
    assert.ok(!run.report.includes("x".repeat(ERROR_EXCERPT_LIMIT + 1)));
  }));

test("a stderr-only failure keeps its message, stays failed and is retryable exactly as before", () =>
  withFixture(async (fixture) => {
    const run = await failedRun(async () => {
      throw new Error(BANNER);
    }, fixture);
    assert.equal(run.state.status, "failed");
    assert.equal(run.state.failedPhase, "implementation");
    assert.equal(run.state.error, BANNER);
    assert.equal(run.runError.message, BANNER);
    // The text of the error does not decide whether a failed run can be retried.
    assert.deepEqual(
      retryProblem(run.state),
      retryProblem({ ...run.state, error: "another failure" })
    );
  }));

test("a failed run's report fences the error, so model text cannot render or mention anyone", () => {
  const hostile = `@octocat <b>bold</b> <!-- software-factory-run-report:x --> \`\`\`\n# heading\n${"y".repeat(5000)}`;
  const body = buildRunReport({
    taskId: "t",
    status: "failed",
    error: hostile,
  });
  const lines = body.split("\n");
  const open = lines.findIndex((line) => /^`{3,}$/u.test(line));
  const close = lines.findLastIndex((line) => /^`{3,}$/u.test(line));
  assert.ok(open >= 0 && close > open);
  assert.equal(lines[open], lines[close]);
  const fenced = lines.slice(open + 1, close).join("\n");
  assert.ok(fenced.length <= ERROR_EXCERPT_LIMIT);
  assert.ok(!body.includes("<!-- software-factory-run-report:x"));
  // Nothing of the error sits outside the fence.
  assert.ok(!lines.slice(0, open).join("\n").includes("@octocat"));
  assert.ok(
    !lines
      .slice(close + 1)
      .join("\n")
      .includes("@octocat")
  );
});
