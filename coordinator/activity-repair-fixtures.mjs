// Shared fixtures for the explicit activity-repair tests: a canonical state directory (with physical aliases) and
// engine executions that end safely while leaving a stale label behind. Not a test file; it holds no assertions.
import "./test-git-env.mjs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask } from "./engine.mjs";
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
  if (!unfinished) await recordRunEnd(state, id, runId);
  return { result, tracker, runId };
}

export async function recordRunEnd(state, id, runId) {
  const directory = join(state, "diagnostics", id);
  await mkdir(directory, { recursive: true });
  await appendFile(
    join(directory, "coordinator-lifecycle.jsonl"),
    `${JSON.stringify({
      at: new Date().toISOString(),
      taskId: id,
      runId,
      pid: 1,
      event: "run-ended",
    })}\n`
  );
}
