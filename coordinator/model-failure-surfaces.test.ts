// A failed model invocation through the CLI seam: the real phase runner over a scripted fake agent. The bounded
// model output reaches the saved state's `error`, the issue report and the `run-error` lifecycle record.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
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
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import type { HarnessContext } from "./agent-phase-harness.ts";
import type { ModelTurn } from "./sandcastle-runner-fakes.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import { main } from "./cli.ts";
import {
  codexStreamError,
  codexTurnFailed,
} from "./provider-stream-fixtures.ts";
import { ERROR_EXCERPT_LIMIT } from "./error-output.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import { retryProblem } from "./retry.ts";
import type { RetryCandidate } from "./retry.ts";
import type { SavedRun } from "./saved-run-validation.ts";
import { parseSavedRun } from "./saved-run-validation.ts";
import {
  isRecord,
  readJson,
  readJsonLines,
} from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const USAGE = "You have reached your usage limit";
const BANNER = "codex exited with code 1:\nReading prompt from stdin...\n";

interface Fixture {
  source: string;
  codexHome: string;
  canonical: string;
}

async function withFixture(body: (fixture: Fixture) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-mf-")));
  const home = process.env.HOME;
  try {
    const source = createScratchRepo(join(root, "source"));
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
      "coordinator",
    );
    await body({ source, codexHome, canonical });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

// The real runner, its sandbox's model replaced by `agent`. The engine's context roots it in the run's own repository,
// whose task branch head the sandbox reports.
type PhaseRunnerFactory = NonNullable<MainDependencies["createPhaseRunner"]>;

function failingRunnerFactory(
  agent: ModelTurn,
  cleanups: (() => Promise<void>)[],
): PhaseRunnerFactory {
  return async (options, task, stateDirectory) => {
    // The failure text under test is Codex's: its stderr banner and its event stream.
    const harness = await agentPhaseHarness(agent, {
      provider: "codex",
      task: { ...task, input: { head: "1".repeat(40) } },
      branch: options.branch,
      modelSelection: options.modelSelection,
      model: options.model,
      diagnosticsDirectory: join(stateDirectory, "diagnostics", task.id),
    });
    cleanups.push(harness.cleanup);
    return {
      run: (phase: string, context: HarnessContext) => {
        harness.sandbox.head = context.currentHead;
        return harness.runner.run(phase, context);
      },
    };
  };
}

// The saved run's `hookBypass` has no `evidence` and its `reasonKind` may be null, which the report and the retry
// decision do not accept; this run has neither.
const isReportable = (
  state: SavedRun,
): state is SavedRun & RunReportState & RetryCandidate =>
  state.reasonKind !== null &&
  (!isRecord(state.hookBypass) || Array.isArray(state.hookBypass.evidence));

async function failedRun(agent: ModelTurn, fixture: Fixture) {
  const cleanups: (() => Promise<void>)[] = [];
  const lines: string[] = [];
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
      },
    ).catch(() => {});
  } finally {
    console.log = log;
    console.error = error;
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  }
  const state = parseSavedRun(
    readJson(
      await readFile(
        join(fixture.canonical, "github-o-r-issue-7-dry.json"),
        "utf8",
      ),
    ),
    { taskId: "github-o-r-issue-7-dry", origin: "loaded" },
  );
  const diagnosticsDirectory = join(
    fixture.canonical,
    "diagnostics",
    "github-o-r-issue-7-dry",
  );
  const lifecycle = readJsonLines(
    await readFile(
      join(diagnosticsDirectory, "coordinator-lifecycle.jsonl"),
      "utf8",
    ),
  ).filter(isRecord);
  assert.ok(isReportable(state));
  const runError = lifecycle.find(({ event }) => event === "run-error");
  assert.ok(runError && typeof runError.message === "string");
  return {
    state,
    report: buildRunReport(state),
    runError: { message: runError.message },
    diagnostics: await readdir(diagnosticsDirectory),
    diagnosticsDirectory,
  };
}

test("Codex: the usage-limit text reaches the saved error, the report and the run-error record, and a diagnostics file", () =>
  withFixture(async (fixture) => {
    const run = await failedRun(async (options) => {
      assert.ok(options.logging.onAgentStreamEvent);
      options.logging.onAgentStreamEvent({
        type: "raw",
        line: codexStreamError(USAGE),
      });
      throw new Error(BANNER);
    }, fixture);
    assert.equal(run.state.status, "failed");
    assert.ok(typeof run.state.error === "string");
    for (const surface of [run.state.error, run.report, run.runError.message]) {
      assert.match(surface, new RegExp(USAGE, "u"));
      assert.match(surface, /Reading prompt from stdin/u);
    }
    const file = run.diagnostics.find((name) =>
      name.endsWith("-model-error.txt"),
    );
    assert.ok(file);
    assert.match(
      await readFile(join(run.diagnosticsDirectory, file), "utf8"),
      new RegExp(USAGE, "u"),
    );
  }));

test("Codex: output over 4000 characters is bounded on every surface and keeps its end", () =>
  withFixture(async (fixture) => {
    const ending = "usage limit reached at the end";
    const run = await failedRun(async (options) => {
      assert.ok(options.logging.onAgentStreamEvent);
      options.logging.onAgentStreamEvent({
        type: "raw",
        line: codexTurnFailed(`${"x".repeat(6000)}${ending}`),
      });
      throw new Error(BANNER);
    }, fixture);
    assert.ok(typeof run.state.error === "string");
    for (const surface of [run.state.error, run.runError.message]) {
      assert.ok(surface.length <= ERROR_EXCERPT_LIMIT);
      assert.ok(surface.trimEnd().endsWith(ending));
    }
    assert.ok(run.report.includes(ending));
    assert.ok(!run.report.includes("x".repeat(ERROR_EXCERPT_LIMIT + 1)));
  }));

test("Codex: a stderr-only failure keeps its message, stays failed and is retryable exactly as before", () =>
  withFixture(async (fixture) => {
    const run = await failedRun(async () => {
      throw new Error(BANNER);
    }, fixture);
    assert.equal(run.state.status, "failed");
    assert.equal(run.state.failedPhase, "implementation");
    assert.equal(run.state.error, BANNER);
    assert.equal(run.runError.message, BANNER);
    // The text of the error does not decide whether a failed run can be retried.
    const changed = { ...run.state, error: "another failure" };
    assert.deepEqual(retryProblem(run.state), retryProblem(changed));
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
  // The error's fence is the first; the run record's own fence follows it.
  const close = lines.findIndex(
    (line, at) => at > open && /^`{3,}$/u.test(line),
  );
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
      .includes("@octocat"),
  );
});
