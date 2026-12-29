// A real coordinator process for the two-process Explore activity tests: the production `explore` and
// `explore publish` commands with injected fixture seams (a file-backed fake label tracker and issue discussion, a
// scripted phase runner, the production record save wrapped with a barrier) and deterministic file barriers. Modes:
// `explore`, `publish`, `abandon` (the production local `abandon`, which never touches a label).
// Barrier points: accepted (investigation running), early-save (after the normal checkpoint and before
// publication), runner-close, final-save (after the final-end save, before the label synchronization and its budget
// start) and final-sync (before the label removal).
// Not a test.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAbandonCommand } from "./abandon.ts";
import { main } from "./cli.ts";
import { runExploreCommand } from "./explore.ts";
import { report } from "./fixtures/explore.ts";
import { createFileBarrier } from "./file-barrier.ts";
import { saveRecordAtomically } from "./save-record.ts";
import { errorMessageText } from "./error-output.ts";
import {
  arrayAt,
  readJson,
  stringsAt,
} from "../scripts/test-support/json-reader.ts";

const shared = process.env.ACTIVITY_SHARED as string;
const name = process.env.ACTIVITY_NAME as string;
const barriers = new Set(
  (process.env.ACTIVITY_BARRIERS ?? "").split(",").filter(Boolean),
);
const labelsPath = join(shared, "labels.json");
const commentsPath = join(shared, "comments.json");
const log = (operation: string) =>
  appendFileSync(join(shared, "calls.log"), `${name} ${operation}\n`);

const barrier = createFileBarrier({ shared, name, points: barriers });

const readJsonFile = (path: string): unknown =>
  readJson(readFileSync(path, "utf8"));
const tracker = {
  async readIssueLabels() {
    log("read");
    return stringsAt(readJsonFile(labelsPath));
  },
  async addIssueLabel({ label }: { label: string }) {
    log("add");
    // Never settles and blocks nothing, so only the synchronization budget ends the add.
    if (process.env.ACTIVITY_STALL_ADD) await new Promise<never>(() => {});
    const labels = stringsAt(readJsonFile(labelsPath));
    if (!labels.includes(label)) labels.push(label);
    writeFileSync(labelsPath, JSON.stringify(labels));
  },
  async removeIssueLabel({ label }: { label: string }) {
    await barrier("final-sync");
    log("remove");
    writeFileSync(
      labelsPath,
      JSON.stringify(
        stringsAt(readJsonFile(labelsPath)).filter((item) => item !== label),
      ),
    );
  },
};

const issueArgument = process.argv.indexOf("--issue");
const issue = Number(process.argv[issueArgument + 1]);

const deps = {
  createExploreGithub: async () =>
    ({
      identity: { mode: "gh-fallback", login: "operator" },
      ...tracker,
      async getIssue() {
        return {
          number: issue,
          title: "Parser",
          body: "Question",
          comments: 0,
          user: { login: "operator" },
          author_association: "OWNER",
        };
      },
      async listComments() {
        return arrayAt(readJsonFile(commentsPath));
      },
      async lockConversation() {
        return "locked";
      },
      async createComment(_issue: number, body: string) {
        await barrier("early-save");
        log("comment");
        const comments = arrayAt(readJsonFile(commentsPath));
        const comment = { id: 100 + comments.length, body };
        writeFileSync(commentsPath, JSON.stringify([...comments, comment]));
        return comment;
      },
    }) as never,
  createPhaseRunner: async () => ({
    async run() {
      await barrier("accepted");
      return report;
    },
    async close() {
      await barrier("runner-close");
    },
  }),
};

// The final-end save is the first save whose record carries `finalEndedAt`. The label synchronization, and its budget,
// start only after this save returns, so a pause here outlasts no budget.
// Later saves that still carry it pass straight through, since a released barrier returns at once.
async function saveRecord(path: string, contents: string) {
  await saveRecordAtomically(path, contents);
  if (JSON.parse(contents).finalEndedAt === undefined) return;
  await barrier("final-save");
}

const budget = process.env.ACTIVITY_BUDGET_MS;
const [mode, ...args] = process.argv.slice(2);
// `main` hands an attended `explore` straight to `runExploreCommand` but has no `saveRecord` seam, so the
// investigation calls it directly.
const command =
  mode === "abandon"
    ? runAbandonCommand(args)
    : mode === "publish"
      ? main(["explore", "publish", ...args], deps)
      : runExploreCommand(args, {
          ...deps,
          saveRecord,
          ...(budget ? { activityBudgetMs: Number(budget) } : {}),
        });
command.then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(errorMessageText(error));
    process.exitCode = 1;
  },
);
