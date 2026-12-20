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
import { dirname, join } from "node:path";
import {
  factoryResult,
  guidanceOf,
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
  type AgentTurn,
  type FileSandbox,
} from "./browser-run-sandbox-fakes.ts";
import { gitChildEnv } from "./git-env.ts";
import type { ReasonKind } from "./reason-kind.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  copySeed,
  seedDirectory,
} from "../scripts/test-support/seed-template.ts";
import {
  prTextFields,
  reviewPrTextFields,
} from "./pull-request-text-fixtures.ts";

const PR_TEXT = { ...prTextFields, prTitle: "feat: add the feature" };

export interface ReviewTurn {
  // The browser validation text, at the end of the review's check prompt.
  guidance: string;
  worktree: string;
  head: string;
}

// What the change under review does besides the fixture's own files: the paths its diff lists. A moved or removed
// path has to be one of `withDashboard`'s `seedFiles`.
export interface Changes {
  add?: string[];
  move?: [from: string, to: string][];
  remove?: string[];
}

export interface RunScript {
  // Made by the implementation turn, or by the pull request's commit.
  changes?: Changes;
  // The browser startup probe; ready unless a test says otherwise.
  startup?: () => ExecResult | Promise<ExecResult>;
  review?: (turn: ReviewTurn) => Promise<FactoryResult>;
  // Each resumed turn of the review (the Correction turn, and a Continuation before it); without it a resumed turn
  // repeats the result before it.
  resume?: (turn: ReviewTurn & { prompt: string }) => Promise<FactoryResult>;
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
  unmetVisualEvidenceNote?: string;
  history: { phase: string; evidence?: { path: string }[] }[];
}

export interface BrowserEvidence {
  status: string;
  repository: string;
  error?: string;
  diagnostic?: string;
  screenshots?: { name: string; path: string; bytes: number }[];
  unmetNote?: string;
}

type Dashboard = Awaited<ReturnType<typeof openDashboard>>;

export async function withDashboard(
  body: (dashboard: Dashboard) => unknown,
  {
    repository = "relomy/dk_dashboard",
    diffBaseProbes = false,
    seedFiles = [] as string[],
  } = {},
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-browser-run-")),
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    await body(
      await openDashboard(root, repository, diffBaseProbes, seedFiles),
    );
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

// A checkout whose origin reads as `repository` on GitHub and is a bare repository on disk, with browser tooling
// provisioned under the private HOME. Each test makes one run in it.
async function openDashboard(
  root: string,
  repository: string,
  probe: boolean,
  seedFiles: string[],
) {
  const tools = join(
    root,
    "home/.local/share/software-factory/browser-tools/playwright-1.65.1",
  );
  await mkdir(join(tools, "node_modules/playwright"), { recursive: true });
  await mkdir(join(tools, "browsers"));
  await writeFile(join(tools, "node_modules/playwright/index.mjs"), "");
  // With `probe`, setup and the checks each end in a command that prints the diff base it sees.
  const probes = (kind: string) => (probe ? [diffBaseProbe(kind)] : []);

  // The seed repositories are identical for every test with the same options, so they are built once per process and copied;
  // only the source's origin URL names the seed, and the copy rewrites it.
  const seed = await seedDirectory(
    JSON.stringify([repository, probe, seedFiles]),
    async (directory) => {
      const seedRemote = join(directory, `github.com/${repository}.git`);
      createScratchRepo(seedRemote, { bare: true });
      const seedSource = createScratchRepo(join(directory, "source"));
      await writeFile(
        join(seedSource, ".factory.json"),
        JSON.stringify({
          setup: [": dashboard-setup", ...probes("setup")],
          // Fails once the feature is there without its correction, and passes on the starting commit.
          checks: [
            "test ! -f feature.txt || test -f fixed.txt",
            ...probes("check"),
          ],
        }),
      );
      for (const file of seedFiles)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Files of one commit.
        await writeFileAt(seedSource, file, `${file}\n`);
      git(seedSource, "add", ".");
      git(seedSource, "commit", "-q", "-m", "seed");
      git(seedSource, "remote", "add", "origin", seedRemote);
      git(seedSource, "push", "-q", "origin", "main");
    },
  );
  copySeed(seed, root, ["source/.git/config"]);
  const source = join(root, "source");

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
      await applyChanges(source, script.changes);
      git(source, "add", ".");
      git(source, "commit", "-q", "-m", "feat: the pull request");
      const head = git(source, "rev-parse", "HEAD");
      git(source, "push", "-q", "origin", "factory/original");
      git(source, "checkout", "-q", "main");
      return runCoordinator(
        paths,
        ["review", "--pr", "7", ...runOptions],
        script,
        { branch: "factory/original", head },
      );
    },
  };
}

async function writeFileAt(root: string, file: string, content: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), content);
}

// Writes the changes in a worktree; the caller commits them.
async function applyChanges(
  worktree: string,
  { add = [], move = [], remove = [] }: Changes = {},
) {
  for (const file of add)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Files of one commit.
    await writeFileAt(worktree, file, `${file}\n`);
  for (const [from, to] of move) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Files of one commit.
    await mkdir(dirname(join(worktree, to)), { recursive: true });
    git(worktree, "mv", from, to);
  }
  for (const file of remove) git(worktree, "rm", "-q", file);
}

async function runCoordinator(
  paths: { root: string; stateDirectory: string },
  args: string[],
  script: RunScript,
  pullRequest?: FakePullRequest,
) {
  const github = fakeGitHub(pullRequest);
  const sandboxes: FileSandbox[] = [];
  // The prompt of every resumed review turn, in order.
  const resumePrompts: string[] = [];
  // One turn of the review session. A commit the script made in the worktree is the turn's commit.
  const reviewTurn = async (
    guidance: string,
    worktree: string,
    answer: (turn: ReviewTurn) => Promise<FactoryResult>,
    breaksChecks = script.reviewerBreaksChecks,
  ): Promise<AgentTurn> => {
    const before = git(worktree, "rev-parse", "HEAD");
    const result = await answer({ guidance, worktree, head: before });
    if (breaksChecks) {
      git(worktree, "rm", "-q", "fixed.txt");
      git(worktree, "commit", "-q", "-m", "fix: undo the correction");
    }
    const head = git(worktree, "rev-parse", "HEAD");
    return {
      commits: head === before ? [] : [{ sha: head }],
      // Every turn of the session carries its id, as Sandcastle's results do; a later turn resumes it by that id.
      iterations: [{ sessionId: "sess-fake" }],
      stdout: factoryResult(
        breaksChecks ? { ...result, ...reviewPrTextFields } : result,
      ),
      resume: async (prompt) => {
        resumePrompts.push(prompt);
        return reviewTurn(guidance, worktree, async (turn) =>
          script.resume ? script.resume({ ...turn, prompt }) : result,
        );
      },
    };
  };
  const commit = async (worktree: string, file: string, changes?: Changes) => {
    await writeFile(join(worktree, file), `${file}\n`);
    await applyChanges(worktree, changes);
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", `feat: add ${file}`);
    return [{ sha: git(worktree, "rev-parse", "HEAD") }];
  };
  // The implement run's review (ADR 0021) is the list of the issue's points, then a resumed check turn, which gets the
  // browser validation text at its end, then the screenshot follow-up when one is owed, then the findings. The script's
  // `review` answers the check turn and its `resume` the follow-up. The findings list none, unless the script's review
  // was `blocked`, which the findings turn reports, or `reviewerBreaksChecks`: then one confirmed finding is fixed by a
  // commit that undoes the correction, so the final checks send the run back to correction.
  const FINDINGS_PROMPT = /^List what you found above/u;
  const finding = {
    axis: "spec",
    title: "The correction is unneeded",
    path: "fixed.txt",
    line: null,
    body: "fixed.txt should go.",
    severity: "required",
    confirmed: true,
  };
  const inSession = (
    turn: AgentTurn,
    checked: FactoryResult,
    worktree: string,
  ): AgentTurn => ({
    ...turn,
    resume: async (prompt) => {
      if (FINDINGS_PROMPT.test(prompt))
        return {
          stdout: factoryResult(
            checked.result === "blocked"
              ? checked
              : {
                  result: "reviewed",
                  findings: script.reviewerBreaksChecks ? [finding] : [],
                },
          ),
          commits: [],
          resume: async () => {
            git(worktree, "rm", "-q", "fixed.txt");
            git(worktree, "commit", "-q", "-m", "fix: undo the correction");
            const sha = git(worktree, "rev-parse", "HEAD");
            return {
              stdout: factoryResult({
                result: "fixed",
                outcomes: [{ number: 1, status: "fixed", commit: sha }],
              }),
              commits: [{ sha }],
            };
          },
        };
      return inSession(await turn.resume!(prompt), checked, worktree);
    },
  });
  const listTurn = async (worktree: string): Promise<AgentTurn> => ({
    stdout: "1. The points the issue asks for.",
    commits: [],
    resume: async (prompt) => {
      let checked: FactoryResult = { result: "reviewed" };
      const turn = await reviewTurn(
        guidanceOf(prompt),
        worktree,
        async (t) => {
          checked = (await script.review?.(t)) ?? {
            result: "reviewed",
            summary: "checked",
          };
          return checked;
        },
        false,
      );
      return inSession(turn, checked, worktree);
    },
  });
  const agent: Agent = async (phase, guidance, worktree) => {
    if (phase !== "review")
      return {
        commits: await (phase === "implementation"
          ? commit(worktree, "feature.txt", script.changes)
          : commit(worktree, "fixed.txt")),
        stdout: factoryResult({ result: "implemented", ...PR_TEXT }),
      };
    if (guidance === undefined) return listTurn(worktree);
    return reviewTurn(
      guidance,
      worktree,
      async (turn) =>
        (await script.review?.(turn)) ?? {
          result: "reviewed",
          summary: "checked",
        },
    );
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
    join(paths.stateDirectory, stateName!),
  );
  return {
    code,
    state,
    sandboxes,
    stderr,
    resumePrompts,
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
              join(paths.stateDirectory, path),
            ),
          ),
      );
      return records.flatMap((record) => record.browserValidation ?? []);
    },
  };
}

async function readJson<Value>(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as Value;
}
