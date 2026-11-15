// A real coordinator process for the two-process activity tests: the production CLI `main` with injected fixture
// seams (issue fetch, writers with a file-backed fake label tracker, phase runner) and file barriers. Not a test.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { main } from "./cli.mjs";
import { gitChildEnv } from "./git-env.mjs";

const shared = process.env.ACTIVITY_SHARED;
const name = process.env.ACTIVITY_NAME;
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
    await barrier("final-sync");
    log("remove");
    writeFileSync(
      labelsPath,
      JSON.stringify(readLabels().filter((item) => item !== label))
    );
  },
};

const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

const deps = {
  fetchIssue: async () => ({ title: "Add it", body: "Please", comments: [] }),
  createWriters: async () => {
    log("writers");
    return {
      identity: { mode: "gh-fallback", login: "operator" },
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
    async run(phase, context) {
      if (phase === "implementation") {
        await barrier("accepted");
        const repository = context.runRepository.repositoryPath;
        git(repository, "checkout", "-q", options.branch);
        git(repository, "commit", "-q", "--allow-empty", "-m", "feat: x");
        return {
          result: "implemented",
          head: git(repository, "rev-parse", "HEAD"),
        };
      }
      if (phase === "checks") return { result: "passed" };
      return { result: "approved", reviewedHead: context.currentHead };
    },
    async close() {
      await barrier("runner-close");
    },
  }),
};

main(process.argv.slice(2), deps).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
);
