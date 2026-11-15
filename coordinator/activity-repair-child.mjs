// A real coordinator process for the two-process repair tests, paused by deterministic file barriers. Modes:
// `engine` and `resume` run the production engine with the production activity lifecycle over a fixture phase
// runner (a stubbed run repository), `repair` runs the production `repair-activity` command and `abandon` the
// production local `abandon` command (which never touches a label). The first three share a file-backed fake label
// tracker. Not a test.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runAbandonCommand } from "./abandon.mjs";
import { runRepairActivityCommand } from "./activity-repair.mjs";
import { recordRunEnd } from "./activity-repair-fixtures.mjs";
import { defaultStateDirectory, runTask } from "./engine.mjs";

const shared = process.env.ACTIVITY_SHARED;
const name = process.env.ACTIVITY_NAME;
const taskId = process.env.ACTIVITY_TASK ?? "task-a";
const barriers = new Set(
  (process.env.ACTIVITY_BARRIERS ?? "").split(",").filter(Boolean)
);
const labelsPath = join(shared, "labels.json");
const log = (operation) =>
  appendFileSync(join(shared, "calls.log"), `${name} ${operation}\n`);

// Reaching a barrier is announced by a file; the test releases it with another. No timing is involved.
async function barrier(point) {
  if (!barriers.has(point)) return;
  writeFileSync(join(shared, `${name}.${point}.reached`), String(process.pid));
  while (!existsSync(join(shared, `${name}.${point}.release`)))
    await new Promise((resolve) => setTimeout(resolve, 10));
}

const readLabels = () => JSON.parse(readFileSync(labelsPath, "utf8"));
const tracker = {
  async readIssueLabels() {
    log("read");
    return readLabels();
  },
  async addIssueLabel({ label }) {
    log("add");
    const labels = readLabels();
    if (!labels.includes(label)) labels.push(label);
    writeFileSync(labelsPath, JSON.stringify(labels));
  },
  async removeIssueLabel({ label }) {
    await barrier("remove");
    log("remove");
    // A failing removal leaves the label stale behind an ended execution.
    if (process.env.ACTIVITY_FAIL_REMOVE) throw new Error("GitHub unavailable");
    writeFileSync(
      labelsPath,
      JSON.stringify(readLabels().filter((item) => item !== label))
    );
  },
};

const SOURCE = { repo: "o/r", issue: 7 };
const head = "4".repeat(40);
const canonical = defaultStateDirectory();
const runRepository = (startingCommit) => ({
  version: 1,
  repositoryPath: "/run/repository",
  sourcePath: process.env.ACTIVITY_SOURCE,
  startingCommit,
  currentHead: startingCommit,
  taskRef: `refs/heads/factory/${taskId}`,
  status: "initialized",
});

async function engine(resumeChecks) {
  const runId = `run-${name}`;
  const task = { id: taskId, title: "Request", request: "Do it", input: {} };
  const common = {
    coordinatorIdentity: {
      commit: "a".repeat(40),
      dirty: false,
      dirtyDigest: null,
    },
    diagnosticsRunId: runId,
    hookGate: async () => ({ detected: false, evidence: [] }),
    activity: {
      source: SOURCE,
      createTracker: () => tracker,
      canonicalDirectory: canonical,
      warn: () => {},
    },
  };
  const runner = {
    async run(phase, context) {
      await barrier(phase);
      if (phase === "implementation") {
        await context.recordTaskWorkspace?.("/run/repository/workspace");
        return { result: "implemented", head };
      }
      if (phase === "checks") return { result: "passed" };
      return { result: "approved", reviewedHead: context.currentHead };
    },
  };
  const startingCommit = process.env.ACTIVITY_START;
  if (resumeChecks)
    await runTask(
      { ...task, input: { head: startingCommit } },
      runner,
      canonical,
      {
        ...common,
        resumeChecks: true,
        reopenRunRepository: (saved) => saved,
      }
    );
  else
    await runTask(task, runner, canonical, {
      ...common,
      startFromMain: { repositoryPath: process.env.ACTIVITY_SOURCE },
      async initializeRunRepository({ startingCommit: commit, record }) {
        await record({ ...runRepository(commit), status: "initializing" });
        await record(runRepository(commit));
        return runRepository(commit);
      },
    });
  // The CLI records the end of its process only after the runner closed and the label was finalized.
  await recordRunEnd(canonical, taskId, runId);
}

const mode = process.argv[2];
const run =
  mode === "abandon"
    ? runAbandonCommand(process.argv.slice(3)).then((code) => {
        process.exitCode = code;
      })
    : mode === "repair"
      ? runRepairActivityCommand(process.argv.slice(3), {
          createTracker: () => tracker,
        }).then((code) => {
          process.exitCode = code;
        })
      : engine(mode === "resume");
run.catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
