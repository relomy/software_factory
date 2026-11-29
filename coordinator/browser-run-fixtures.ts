// Whole coordinator runs of the allowlisted repository through the CLI, with the CLI's own phase runner factory: real
// temporary git repositories and worktrees, fake GitHub, and fake sandboxes that record what each was opened with and
// what ran in it. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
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
import {
  factoryResult,
  type ExecResult,
  type SandboxOptions,
} from "./browser-review-fixtures.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { main, makePhaseRunner } from "./cli.ts";
import {
  fakeFileSandbox,
  fakeWorktrees,
  type FileSandbox,
} from "./browser-run-sandboxes.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const PR_TEXT = {
  prTitle: "feat: add the feature",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};

export interface ReviewTurn {
  // The `{{browserValidation}}` prompt argument.
  guidance: string;
  worktree: string;
  head: string;
}

export interface RunScript {
  // The browser startup probe; ready unless a test says otherwise.
  startup?: () => ExecResult;
  review?: (turn: ReviewTurn) => Promise<Record<string, unknown>>;
}

// What the tests read of the saved run, and of a review's `browserValidation` evidence.
export interface SavedState {
  status: string;
  error?: string;
  startingCommit: string;
  currentHead: string;
  reasonKind?: string;
  questions?: string[];
  correctionCycles: number;
  publication: { commit: string };
  history: { phase: string; evidence?: { path: string }[] }[];
}

export interface BrowserEvidence {
  status: string;
  repository: string;
  error?: string;
  diagnostic?: string;
  screenshots?: { name: string; path: string; bytes: number }[];
}

type Dashboard = Awaited<ReturnType<typeof openDashboard>>;

export async function withDashboard(body: (dashboard: Dashboard) => unknown) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-browser-run-"))
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    await body(await openDashboard(root));
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

// A checkout whose origin reads as relomy/dk_dashboard on GitHub and is a bare repository on disk, with browser
// tooling provisioned under the private HOME.
async function openDashboard(root: string) {
  const tools = join(
    root,
    "home/.local/share/software-factory/browser-tools/playwright-1.65.1"
  );
  await mkdir(join(tools, "node_modules/playwright"), { recursive: true });
  await mkdir(join(tools, "browsers"));
  await writeFile(join(tools, "node_modules/playwright/index.mjs"), "");

  const remote = join(root, "github.com/relomy/dk_dashboard.git");
  createScratchRepo(remote, { bare: true });
  const source = createScratchRepo(join(root, "source"));
  await writeFile(
    join(source, ".factory.json"),
    JSON.stringify({
      setup: [": dashboard-setup"],
      // Fails once the feature is there without its correction, and passes on the starting commit.
      checks: ["test ! -f feature.txt || test -f fixed.txt"],
    })
  );
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "seed");
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "-q", "origin", "main");

  const codexHome = join(root, "codex-home");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const stateDirectory = join(root, "state");
  const runOptions = [
    "--repo",
    source,
    "--state-dir",
    stateDirectory,
    "--runner",
    "sandcastle",
    "--model",
    "gpt-6-luna",
    "--codex-home",
    codexHome,
  ];

  return {
    root,
    source,
    tools,
    stateDirectory,
    // `run --issue`: implementation, checks, correction, draft publication and the review within the run.
    implement: (script: RunScript = {}) =>
      runCoordinator(
        { root, source, stateDirectory },
        ["run", "--issue", "5", ...runOptions],
        script
      ),
  };
}

function fakeGitHub(source: string) {
  const comments: string[] = [];
  const published = new Map<string, string>();
  const pullRequest = {
    number: 7,
    url: "https://example.invalid/pull/7",
    draft: true,
  };
  const tracker = {
    findPullRequest: async () => null,
    createDraftPullRequest: async () => pullRequest,
    postReviewComment: async ({ body }: { body: string }) => {
      comments.push(body);
      return { id: comments.length };
    },
    updatePullRequest: async () => {},
    markReady: async () => ({ ...pullRequest, draft: false }),
  };
  const publication = {
    git: {
      remoteBranchSha: async ({ branch }: { branch: string }) =>
        published.get(branch) ?? null,
      publishBranch: async (push: { branch: string; commit: string }) => {
        published.set(push.branch, push.commit);
        return push;
      },
    },
    tracker,
  };
  return {
    comments,
    source,
    writers: {
      identity: { mode: "gh-fallback", login: null },
      tracker,
      publication,
      discussionReader: async () => [],
      report: { local: true },
    },
  };
}

async function runCoordinator(
  paths: { root: string; source: string; stateDirectory: string },
  args: string[],
  script: RunScript
) {
  const github = fakeGitHub(paths.source);
  const sandboxes: FileSandbox[] = [];
  const agent = async (
    phase: string,
    guidance: string,
    worktree: string
  ): Promise<{ stdout: string; commits: { sha: string }[] }> => {
    if (phase === "review") {
      const head = git(worktree, "rev-parse", "HEAD");
      const result = (await script.review?.({ guidance, worktree, head })) ?? {
        result: "reviewed",
        summary: "checked",
      };
      return { stdout: factoryResult(result as never), commits: [] };
    }
    const file = phase === "implementation" ? "feature.txt" : "fixed.txt";
    await writeFile(join(worktree, file), `${phase}\n`);
    git(worktree, "add", file);
    git(worktree, "commit", "-q", "-m", `feat: ${phase}`);
    return {
      stdout: factoryResult({ result: "implemented", ...PR_TEXT } as never),
      commits: [{ sha: git(worktree, "rev-parse", "HEAD") }],
    };
  };

  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  let code: number | undefined;
  try {
    code = await main(args, {
      coordinatorIdentity,
      createWriters: async () => github.writers as never,
      createActivityTracker: () => {
        throw new Error("a run outside the canonical state directory");
      },
      fetchIssue: async () => ({
        title: "Add the feature",
        body: "Add the feature to the header.",
        comments: [],
      }),
      // The CLI's own factory; only the native dependencies are replaced, as the runner's fixtures replace them.
      createPhaseRunner: async (...factory) => {
        const runner = await makePhaseRunner(...factory);
        Object.assign(runner, {
          resolveGitTool: () =>
            execFileSync("sh", ["-c", "command -v git"], {
              encoding: "utf8",
            }).trim(),
          sandboxProvider: (options: SandboxOptions) => options,
          createWorktree: fakeWorktrees(paths.root, (options, worktree) => {
            const sandbox = fakeFileSandbox({
              options,
              worktree,
              agent,
              startup: script.startup,
            });
            sandboxes.push(sandbox);
            return sandbox;
          }),
        });
        return runner;
      },
    });
  } finally {
    console.log = log;
    console.error = error;
  }

  const names = await readdir(paths.stateDirectory);
  const [stateName] = names.filter((name) => name.endsWith(".json"));
  const state = await readJson<SavedState>(
    join(paths.stateDirectory, stateName!)
  );
  return {
    code,
    state,
    sandboxes,
    comments: github.comments,
    // The `browserValidation` records of the review phase's evidence files.
    async browserEvidence() {
      const records = await Promise.all(
        state.history
          .filter((entry) => entry.phase === "review")
          .flatMap((entry) => entry.evidence ?? [])
          .map(({ path }) =>
            readJson<{ browserValidation?: BrowserEvidence }>(
              join(paths.stateDirectory, path)
            )
          )
      );
      return records.flatMap((record) => record.browserValidation ?? []);
    },
  };
}

async function readJson<Value>(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as Value;
}
