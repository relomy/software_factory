// Shared fixtures for the explicit activity-repair tests: a canonical state directory (with physical aliases) and
// engine executions that end safely while leaving a stale label behind. Not a test file; it holds no assertions.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abandonExecution, contentDigest } from "./abandon.mjs";
import { executionRun } from "./execution-run.mjs";
import { runTask } from "./engine.mjs";
import { createProcessDiagnostics } from "./process-diagnostics.mjs";
import {
  SOURCE,
  coordinatorIdentity,
  fakeTracker,
  scenario,
  taskNamed,
} from "./activity-fixtures.mjs";

export const LABEL = "agent:in-progress";

export async function withCanonical(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-repair-")));
  try {
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });
    await symlink(home, join(root, "home-link"));
    const aliases = [
      join(
        root,
        "home-link",
        ".local",
        "share",
        "software-factory",
        "coordinator"
      ),
      join(canonical, "..", "coordinator"),
    ];
    const alternate = join(root, "alternate");
    await mkdir(alternate);
    await body({ root, canonical, aliases, alternate });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// A tracker whose `remove` fails, so an ended execution leaves its label behind (the stale-label case).
export const stuckTracker = (labels = ["bug"]) =>
  fakeTracker({
    labels,
    hooks: {
      remove: async () => {
        throw new Error("GitHub unavailable");
      },
    },
  });

/**
 * Runs one engine execution to a saved terminal outcome in `state`, with activity enabled and its removal
 * failing. Like the CLI it links a diagnostics run, and (unless `unfinished`) records the run's end.
 */
export async function endedRun(
  state,
  {
    id = "task-a",
    scenarioName = "human-review",
    source = SOURCE,
    tracker = stuckTracker(),
    resumeChecks = false,
    unfinished = false,
    canonicalDirectory = state,
  } = {}
) {
  const runId = `run-${id}-${Math.random().toString(16).slice(2)}`;
  const result = await runTask(taskNamed(id), scenario(scenarioName), state, {
    coordinatorIdentity,
    diagnosticsRunId: runId,
    resumeChecks,
    activity: {
      source,
      createTracker: () => tracker,
      canonicalDirectory,
      warn: () => {},
    },
  });
  if (!unfinished) recordRunEnd(state, id, runId);
  return { result, tracker, runId };
}

// Records the run's end through the production diagnostics writer, never a hand-written copy of its format.
export function recordRunEnd(state, id, runId) {
  createProcessDiagnostics({
    diagnosticsDirectory: join(state, "diagnostics", id),
    taskId: id,
    runId,
  }).record("run-ended");
}

/**
 * Leaves an engine execution exactly as a crash would strand it: the record as saved while its first phase
 * started (running, activity accepted, label added) and its label removal impossible. No `run-ended` is recorded.
 */
export async function crashedRun(
  state,
  {
    id = "task-a",
    source = SOURCE,
    tracker = stuckTracker(),
    canonicalDirectory = state,
  } = {}
) {
  const runId = `run-${id}-${Math.random().toString(16).slice(2)}`;
  const path = join(state, `${id}.json`);
  let snapshot;
  await runTask(
    taskNamed(id),
    {
      async run() {
        snapshot = await readFile(path, "utf8");
        throw new Error("simulated crash");
      },
    },
    state,
    {
      coordinatorIdentity,
      diagnosticsRunId: runId,
      activity: {
        source,
        createTracker: () => tracker,
        canonicalDirectory,
        warn: () => {},
      },
    }
  ).catch((error) => {
    if (!/simulated crash/u.test(error?.message)) throw error;
  });
  await writeFile(path, snapshot);
  return { tracker, runId, path, saved: JSON.parse(snapshot) };
}

/** The operator's explicit local abandonment of one saved record, as the `abandon` command records it. */
export async function abandonSaved(state, id, extra = {}) {
  const path = join(state, `${id}.json`);
  const raw = await readFile(path, "utf8");
  const record = JSON.parse(raw);
  return abandonExecution({
    stateDirectory: state,
    taskId: id,
    reason: "coordinator crashed; inspected and stopped",
    evidence: "operator-notes/2026-11-15",
    attestStopped: true,
    expectedDigest: contentDigest(raw),
    ...(executionRun(record, id).runId
      ? { expectedRunId: executionRun(record, id).runId }
      : {}),
    ...extra,
  });
}
