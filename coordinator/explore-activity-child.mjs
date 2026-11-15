// A real coordinator process for the two-process Explore activity tests: the production `explore`,
// `explore publish` and `repair-activity` commands with injected fixture seams (a file-backed fake label tracker and
// issue discussion, a scripted phase runner) and deterministic file barriers. Modes: `explore`, `publish`, `repair`, `abandon` (the production local `abandon`, which never touches a label).
// Barrier points: accepted (investigation running), early-save (after the normal checkpoint and before
// publication), runner-close, final-save (after the final-end save) and final-sync (before the label removal).
// Not a test.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runAbandonCommand } from "./abandon.mjs";
import { main } from "./cli.mjs";
import { runRepairActivityCommand } from "./activity-repair.mjs";
import { report } from "./fixtures/explore.mjs";

const shared = process.env.ACTIVITY_SHARED;
const name = process.env.ACTIVITY_NAME;
const barriers = new Set(
  (process.env.ACTIVITY_BARRIERS ?? "").split(",").filter(Boolean)
);
const labelsPath = join(shared, "labels.json");
const commentsPath = join(shared, "comments.json");
const log = (operation) =>
  appendFileSync(join(shared, "calls.log"), `${name} ${operation}\n`);

// Reaching a barrier is announced by a file; the test releases it with another. No timing is involved.
async function barrier(point) {
  if (!barriers.has(point)) return;
  writeFileSync(join(shared, `${name}.${point}.reached`), String(process.pid));
  while (!existsSync(join(shared, `${name}.${point}.release`)))
    await new Promise((resolve) => setTimeout(resolve, 10));
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
let closed = false;
let finalSaveReached = false;
const tracker = {
  async readIssueLabels() {
    log("read");
    // The first observation after runner close follows the final-end save.
    if (closed && !finalSaveReached) {
      finalSaveReached = true;
      await barrier("final-save");
    }
    return readJson(labelsPath);
  },
  async addIssueLabel({ label }) {
    log("add");
    const labels = readJson(labelsPath);
    if (!labels.includes(label)) labels.push(label);
    writeFileSync(labelsPath, JSON.stringify(labels));
  },
  async removeIssueLabel({ label }) {
    await barrier("final-sync");
    log("remove");
    writeFileSync(
      labelsPath,
      JSON.stringify(readJson(labelsPath).filter((item) => item !== label))
    );
  },
};

const issueArgument = process.argv.indexOf("--issue");
const issue = Number(process.argv[issueArgument + 1]);

const deps = {
  createExploreGithub: async () => ({
    identity: { mode: "gh-fallback", login: "operator" },
    ...tracker,
    async getIssue() {
      return { number: issue, title: "Parser", body: "Question", comments: 0 };
    },
    async listComments() {
      return readJson(commentsPath);
    },
    async createComment(_issue, body) {
      await barrier("early-save");
      log("comment");
      const comments = readJson(commentsPath);
      const comment = { id: 100 + comments.length, body };
      writeFileSync(commentsPath, JSON.stringify([...comments, comment]));
      return comment;
    },
  }),
  createPhaseRunner: async () => ({
    async run() {
      await barrier("accepted");
      return report;
    },
    async close() {
      await barrier("runner-close");
      closed = true;
    },
  }),
};

const [mode, ...args] = process.argv.slice(2);
const command =
  mode === "abandon"
    ? runAbandonCommand(args)
    : mode === "repair"
      ? runRepairActivityCommand(args, { createTracker: () => tracker })
      : main(
          mode === "publish"
            ? ["explore", "publish", ...args]
            : ["explore", ...args],
          deps
        );
command.then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
);
