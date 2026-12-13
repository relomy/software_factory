// Whole coordinator runs of the allowlisted repository through the CLI, with the CLI's own phase runner factory: real
// temporary git repositories and worktrees, fake GitHub, and fake sandboxes that record what each was opened with and
// what ran in it. Not a test file.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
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
  type FactoryResult,
  type SandboxOptions,
} from "./browser-review-fixtures.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import { main, makePhaseRunner } from "./cli.ts";
import { fakeGitHub, type FakePullRequest } from "./browser-run-github.ts";
import {
  diffBaseProbe,
  fakeFileSandbox,
  fakeWorktrees,
  type Agent,
  type FileSandbox,
} from "./browser-run-sandbox-fakes.ts";
import { gitChildEnv } from "./git-env.ts";
import type { ReasonKind } from "./reason-kind.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  prTextFields,
  reviewPrTextFields,
} from "./pull-request-text-fixtures.ts";

const PR_TEXT = { ...prTextFields, prTitle: "feat: add the feature" };

export interface ReviewTurn {
  // The `{{browserValidation}}` prompt argument.
  guidance: string;
  worktree: string;
  head: string;
}

export interface RunScript {
  // The browser startup probe; ready unless a test says otherwise.
  startup?: () => ExecResult | Promise<ExecResult>;
  review?: (turn: ReviewTurn) => Promise<FactoryResult>;
  // The review leaves a commit that undoes the correction, so the final checks send the run back to correction.
  reviewerBreaksChecks?: boolean;
}

// What the tests read of the saved run, and of a review's `browserValidation` evidence.
export interface SavedState {
  taskId: string;
  status: string;
  error?: string;
  startingCommit: string;
  currentHead: string;
  reasonKind?: ReasonKind;
  questions?: string[];
  blocker?: string | null;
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

export async function withDashboard(
  body: (dashboard: Dashboard) => unknown,
  { repository = "relomy/dk_dashboard", diffBaseProbes = false } = {}
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-browser-run-"))
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    await body(await openDashboard(root, repository, diffBaseProbes));
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

// A checkout whose origin reads as `repository` on GitHub and is a bare repository on disk, with browser tooling
// provisioned under the private HOME. Each test makes one run in it.
async function openDashboard(root: string, repository: string, probe: boolean) {
  const tools = join(
    root,
    "home/.local/share/software-factory/browser-tools/playwright-1.65.1"
  );
  await mkdir(join(tools, "node_modules/playwright"), { recursive: true });
  await mkdir(join(tools, "browsers"));
  await writeFile(join(tools, "node_modules/playwright/index.mjs"), "");
  // With `probe`, setup and the checks each end in a command that prints the diff base it sees.
  const probes = (kind: string) => (probe ? [diffBaseProbe(kind)] : []);

  const remote = join(root, `github.com/${repository}.git`);
  createScratchRepo(remote, { bare: true });
  const source = createScratchRepo(join(root, "source"));
  await writeFile(
    join(source, ".factory.json"),
    JSON.stringify({
      setup: [": dashboard-setup", ...probes("setup")],
      // Fails once the feature is there without its correction, and passes on the starting commit.
      checks: [
        "test ! -f feature.txt || test -f fixed.txt",
        ...probes("check"),
      ],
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

  const paths = { root, stateDirectory };
  return {
    tools,
    source,
    stateDirectory,
    // Any other invocation, such as `run --task` and its `--resume-checks`, with the dashboard's run options.
    run: (args: string[], script: RunScript = {}) =>
      runCoordinator(paths, [...args, ...runOptions], script),
    // `run --issue`: implementation, checks, correction, draft publication and the review within the run.
    implement: (script: RunScript = {}) =>
      runCoordinator(paths, ["run", "--issue", "5", ...runOptions], script),
    // `review --pr`: the standalone review of a pull request whose head already passes the checks.
    async reviewPullRequest(script: RunScript = {}) {
      git(source, "checkout", "-q", "-b", "factory/original");
      for (const file of ["feature.txt", "fixed.txt"])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Two files of one commit.
        await writeFile(join(source, file), "pull request\n");
      git(source, "add", ".");
      git(source, "commit", "-q", "-m", "feat: the pull request");
      const head = git(source, "rev-parse", "HEAD");
      git(source, "push", "-q", "origin", "factory/original");
      git(source, "checkout", "-q", "main");
      return runCoordinator(
        paths,
        ["review", "--pr", "7", ...runOptions],
        script,
        { branch: "factory/original", head }
      );
    },
  };
}

async function runCoordinator(
  paths: { root: string; stateDirectory: string },
  args: string[],
  script: RunScript,
  pullRequest?: FakePullRequest
) {
  const github = fakeGitHub(pullRequest);
  const sandboxes: FileSandbox[] = [];
  const commit = async (worktree: string, file: string) => {
    await writeFile(join(worktree, file), `${file}\n`);
    git(worktree, "add", file);
    git(worktree, "commit", "-q", "-m", `feat: add ${file}`);
    return [{ sha: git(worktree, "rev-parse", "HEAD") }];
  };
  const agent: Agent = async (phase, guidance, worktree) => {
    if (phase !== "review")
      return {
        commits: await commit(
          worktree,
          phase === "implementation" ? "feature.txt" : "fixed.txt"
        ),
        stdout: factoryResult({ result: "implemented", ...PR_TEXT }),
      };
    const head = git(worktree, "rev-parse", "HEAD");
    const result = (await script.review?.({ guidance, worktree, head })) ?? {
      result: "reviewed",
      summary: "checked",
    };
    if (!script.reviewerBreaksChecks)
      return { stdout: factoryResult(result), commits: [] };
    git(worktree, "rm", "-q", "fixed.txt");
    git(worktree, "commit", "-q", "-m", "fix: undo the correction");
    return {
      commits: [{ sha: git(worktree, "rev-parse", "HEAD") }],
      stdout: factoryResult({ ...result, ...reviewPrTextFields }),
    };
  };

  const log = console.log;
  const error = console.error;
  const stderr: string[] = [];
  console.log = () => {};
  console.error = (...parts: unknown[]) => void stderr.push(parts.join(" "));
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
              env: gitChildEnv(),
            }).trim(),
          sandboxProvider: (options: SandboxOptions) => options,
          createWorktree: fakeWorktrees((options, worktree) => {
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
    stderr,
    comments: github.comments,
    screenshots: github.screenshots,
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
