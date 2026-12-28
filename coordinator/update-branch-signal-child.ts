// A real `update-branch` command process for `update-branch-signal.test.ts`: the production `runUpdateBranchCommand`
// with injected writers (a file-backed label transport and a pull request read from the fixture's origin) and a phase
// runner whose checks are a slow step: a real child process that runs until the run's signal stops it. Not a test.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "./file-barrier.ts";
import { gitChildEnv } from "./git-env.ts";
import { registerRealSandcastleShutdown } from "./sandcastle-shutdown-fixture.ts";
import { runUpdateBranchCommand } from "./update-branch-command.ts";

const shared = process.env.UB_SHARED!;
const origin = process.env.UB_ORIGIN!;
const branch = process.env.UB_BRANCH!;
const labelsPath = join(shared, "labels.json");
const readLabels = () =>
  JSON.parse(readFileSync(labelsPath, "utf8")) as string[];

const tracker = {
  async lockConversation() {
    return "locked" as const;
  },
  async getPullRequest() {
    return {
      number: 7,
      url: "https://github.com/owner/repo/pull/7",
      draft: true,
      title: "Change line 3",
      body: "Makes line 3 say something else.",
      state: "open",
      branch,
      head: execFileSync("git", ["rev-parse", `refs/heads/${branch}`], {
        cwd: origin,
        env: gitChildEnv(),
      })
        .toString()
        .trim(),
      baseBranch: "main",
      crossRepository: false,
      author: { login: "owner", association: "OWNER", type: "User" },
    };
  },
  async createComment(_issue: number, body: string) {
    appendFileSync(join(shared, "comments.log"), `${JSON.stringify(body)}\n`);
    return {};
  },
  async readIssueLabels() {
    return readLabels();
  },
  async addIssueLabel({ label }: { label: string }) {
    writeFileSync(
      labelsPath,
      JSON.stringify([...new Set([...readLabels(), label])]),
    );
  },
  async removeIssueLabel({ label }: { label: string }) {
    writeFileSync(
      labelsPath,
      JSON.stringify(readLabels().filter((item) => item !== label)),
    );
  },
};

const identity = { mode: "gh-fallback" as const, login: "operator" };

// Each signal the process receives leaves a marker, so the test knows it arrived before it releases the close.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => writeFileSync(join(shared, `signal.${signal}`), ""));

// An open sandbox: the real Sandcastle handlers are installed, and its teardown leaves a marker.
await registerRealSandcastleShutdown(() =>
  writeFileSync(join(shared, "sandbox.teardown"), ""),
);

const code = await runUpdateBranchCommand(process.argv.slice(2), {
  session: { mode: "gh-fallback", secrets: () => [] } as never,
  createWriters: async () => ({ tracker, identity }),
  createActivityTracker: () => ({ tracker, identity }),
  writeRunRecord: async (record) => {
    writeFileSync(join(shared, "run-record.json"), JSON.stringify(record));
  },
  createPhaseRunner: async () => ({
    // The slow step: a real process that stays until the run's signal says stop, and is stopped then.
    run: (_phase: string, context: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        const slow = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          { stdio: "ignore" },
        );
        writeFileSync(join(shared, "slow.pid"), String(slow.pid));
        context.signal?.addEventListener(
          "abort",
          () => {
            slow.kill("SIGKILL");
            reject(context.signal!.reason);
          },
          { once: true },
        );
        writeFileSync(join(shared, "checks.started"), "");
      }),
    // A close held until the test creates `close.release`, so a second signal arrives while the cleanup is still
    // running whatever the host's speed; each close is counted.
    close: async () => {
      appendFileSync(join(shared, "close.log"), "closed\n");
      await waitForFile(join(shared, "close.release"));
    },
  }),
});
process.exitCode = code;
