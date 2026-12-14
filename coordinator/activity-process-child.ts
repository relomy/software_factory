// A real coordinator process for the two-process activity tests: the production CLI `main` with injected fixture
// seams (issue fetch, writers with a file-backed fake label tracker, phase runner) and file barriers. Not a test.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "./cli.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { PhaseContext } from "./run-task-types.ts";
import { createFileBarrier } from "./file-barrier.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const shared = process.env.ACTIVITY_SHARED!;
const name = process.env.ACTIVITY_NAME!;
const barriers = new Set(
  (process.env.ACTIVITY_BARRIERS ?? "").split(",").filter(Boolean),
);
const labelsPath = join(shared, "labels.json");
const log = (operation: string) =>
  appendFileSync(join(shared, "calls.log"), `${name} ${operation}\n`);

const barrier = createFileBarrier({ shared, name, points: barriers });

const readLabels = (): string[] =>
  JSON.parse(readFileSync(labelsPath, "utf8")) as string[];
const tracker = {
  async lockConversation() {
    return "locked" as const;
  },
  async readIssueLabels() {
    log("read");
    return readLabels();
  },
  async addIssueLabel({ label }: { label: string }) {
    log("add");
    const labels = readLabels();
    if (!labels.includes(label)) labels.push(label);
    writeFileSync(labelsPath, JSON.stringify(labels));
  },
  async removeIssueLabel({ label }: { label: string }) {
    await barrier("final-sync");
    log("remove");
    writeFileSync(
      labelsPath,
      JSON.stringify(readLabels().filter((item) => item !== label)),
    );
  },
};

const createActivityTracker = async () => {
  log("tracker");
  return {
    tracker,
    identity: { mode: "gh-fallback" as const, login: "operator" },
  };
};

const deps: MainDependencies = {
  coordinatorIdentity,
  createActivityTracker,
  fetchIssue: async () => ({ title: "Add it", body: "Please", comments: [] }),
  createWriters: async () => {
    log("writers");
    return {
      identity: { mode: "gh-fallback" as const, login: "operator" },
      tracker,
      report: {
        repo: "o/r",
        issue: 1,
        reporter: {
          publish: async () => {
            await barrier("terminal-save");
            return { status: "published", commentId: 1 };
          },
        },
      },
      discussionReader: async () => [],
    };
  },
  createPhaseRunner: async (options) => ({
    async run(phase: string, context: PhaseContext) {
      if (phase === "implementation") {
        await barrier("accepted");
        const repository = context.runRepository!.repositoryPath;
        git(repository, "checkout", "-q", options.branch!);
        git(repository, "commit", "-q", "--allow-empty", "-m", "feat: x");
        return {
          result: "implemented",
          head: git(repository, "rev-parse", "HEAD"),
        };
      }
      if (phase === "checks")
        return process.env.ACTIVITY_CHECKS_FAIL
          ? { result: "failed", findings: ["red"] }
          : { result: "passed" };
      return { result: "approved", reviewedHead: context.currentHead };
    },
    async close() {
      await barrier("runner-close");
    },
  }),
};

const argv = process.argv.slice(2);
const run = main(argv, deps);

run.then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(
      error instanceof Error
        ? process.env.ACTIVITY_DEBUG
          ? error.stack
          : error.message
        : String(error),
    );
    process.exitCode = 1;
  },
);
