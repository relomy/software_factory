// Shared fixtures for the abandonment tests: a canonical state directory (with physical aliases), an engine execution
// stranded by a crash with its label left behind, and the operator's explicit local abandonment of a saved record.
// Not a test file; it holds no assertions.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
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
import { abandonExecution, contentDigest } from "./abandon.ts";
import type { AbandonInput } from "./abandon.ts";
import { executionRun } from "./execution-run.ts";
import { readRecord } from "../scripts/test-support/json-reader.ts";
import { runTask } from "./engine.ts";
import {
  SOURCE,
  coordinatorIdentity,
  fakeTracker,
  taskNamed,
} from "./activity-fixtures.ts";

export const LABEL = "agent:in-progress";

interface CanonicalPaths {
  root: string;
  canonical: string;
  aliases: string[];
  alternate: string;
}

export async function withCanonical(
  body: (paths: CanonicalPaths) => Promise<unknown>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-abandonment-")),
  );
  try {
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator",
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
        "coordinator",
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

// A tracker whose `remove` fails, so an execution leaves its label behind (the stale-label case).
const stuckTracker = (labels = ["bug"]) =>
  fakeTracker({
    labels,
    hooks: {
      remove: async () => {
        throw new Error("GitHub unavailable");
      },
    },
  });

/**
 * Leaves an engine execution exactly as a crash would strand it: the record as saved while its first phase
 * started (running, activity accepted, label added) and its label removal impossible. No `run-ended` is recorded.
 */
export async function crashedRun(
  state: string,
  {
    id = "task-a",
    source = SOURCE,
    tracker = stuckTracker(),
    canonicalDirectory = state,
  } = {},
) {
  const runId = `run-${id}-${Math.random().toString(16).slice(2)}`;
  const path = join(state, `${id}.json`);
  let snapshot!: string;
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
    },
  ).catch((error: unknown) => {
    if (!(error instanceof Error && /simulated crash/u.test(error.message)))
      throw error;
  });
  await writeFile(path, snapshot);
  return { tracker, runId, path, saved: readRecord(snapshot) };
}

/** The operator's explicit local abandonment of one saved record, as the `abandon` command records it. */
export async function abandonSaved(
  state: string,
  id: string,
  extra: AbandonInput = {},
) {
  const path = join(state, `${id}.json`);
  const raw = await readFile(path, "utf8");
  const record = readRecord(raw);
  const { runId } = executionRun(
    {
      kind: typeof record.kind === "string" ? record.kind : undefined,
      runId: record.runId,
      diagnosticsRunIds: record.diagnosticsRunIds,
      events: record.events,
    },
    id,
  );
  return abandonExecution({
    stateDirectory: state,
    taskId: id,
    reason: "coordinator crashed; inspected and stopped",
    evidence: "operator-notes/2026-11-15",
    attestStopped: true,
    expectedDigest: contentDigest(raw),
    ...(runId ? { expectedRunId: runId } : {}),
    ...extra,
  });
}
