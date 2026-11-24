// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export type MainDeps = Parameters<typeof main>[1];
export type CreatePhaseRunner = NonNullable<
  NonNullable<MainDeps>["createPhaseRunner"]
>;
export type PhaseRunner = ReturnType<CreatePhaseRunner>;
export type CreateWriters = NonNullable<NonNullable<MainDeps>["createWriters"]>;
export type RunnerArguments = Parameters<CreatePhaseRunner>;
export type PhaseContext = Record<string, unknown>;
type PhaseHandlers = Record<string, (context: PhaseContext) => unknown>;
type RootPaths = { root: string; repository: string; stateDir: string };
type ReviewPrEnvironment = {
  args: string[];
  createWriters: CreateWriters;
  writes: string[];
  stateDir: string;
  baseTip: string;
  branchPoint: string;
  prHead: string;
};

// The one `as unknown as` in these CLI config tests. The types `allowJs` infers for `main` reject the
// partial writers and the throwing synchronous factory fakes, so each test casts only the value that
// needs it (`fakeOf<CreateWriters>`, `fakeOf<CreatePhaseRunner>`) and every other
// dependency stays type-checked.
// Remove it once `main`'s dependencies are explicitly typed.
// oxlint-disable-next-line quality/no-chained-type-assertions -- deliberate test-fake cast, until `main`'s dependencies are typed
export const fakeOf = <T>(value: unknown): T => value as unknown as T;

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
export const factoryJson = (config: unknown) => JSON.stringify(config);

export async function commitFile(
  repository: string,
  name: string,
  contents: string,
  message: string
) {
  await writeFile(join(repository, name), contents);
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

export async function withRoot(body: (paths: RootPaths) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "factory-cli-config-"));
  try {
    const repository = createScratchRepo(join(root, "repo"));
    await body({ root, repository, stateDir: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function writeTask(root: string, task: unknown) {
  const path = join(root, "task.json");
  await writeFile(path, JSON.stringify(task));
  return path;
}

export const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

// Runs the CLI in-process with its console output captured.
export async function runCli(args: string[], deps?: MainDeps) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    const merged = { coordinatorIdentity, ...deps };
    return await main(args, merged);
  } finally {
    console.log = log;
    console.error = error;
  }
}

// A phase runner factory that records the checks it was built with and what each phase saw.
export function recordingRunners(handlers: PhaseHandlers = {}) {
  const created: { checks: RunnerArguments[3] }[] = [];
  const runs: {
    options: RunnerArguments[0];
    task: RunnerArguments[1];
    stateDirectory: RunnerArguments[2];
    checks: RunnerArguments[3];
  }[] = [];
  const setups: RunnerArguments[4][] = [];
  const phases: { phase: string; context: PhaseContext }[] = [];
  return {
    created,
    runs,
    setups,
    phases,
    createPhaseRunner: async (
      options: RunnerArguments[0],
      task: RunnerArguments[1],
      stateDirectory: RunnerArguments[2],
      checks: RunnerArguments[3],
      setup: RunnerArguments[4]
    ) => {
      created.push({ checks });
      runs.push({ options, task, stateDirectory, checks });
      setups.push(setup);
      return {
        async run(phase: string, context: PhaseContext) {
          phases.push({ phase, context });
          if (handlers[phase]) return handlers[phase](context);

          if (phase === "checks") return { result: "passed" };
          throw new Error(`unexpected phase ${phase}`);
        },
      };
    },
  };
}

export const unusedWriters = () => {
  throw new Error("writers must not be created");
};

export async function reviewPrEnvironment(
  body: (environment: ReviewPrEnvironment) => Promise<void>,
  { baseConfig }: { baseConfig: string }
) {
  return withRoot(async ({ root, repository, stateDir }) => {
    const remote = join(root, "remote.git");
    createScratchRepo(remote, { bare: true });
    git(repository, "remote", "add", "origin", remote);
    const shared = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["stale"] }),
      "one"
    );
    const baseTip = await commitFile(
      repository,
      ".factory.json",
      baseConfig,
      "base tip"
    );
    git(repository, "push", "-q", "origin", "main");
    // The source checkout's own main is stale; only origin has the base tip.
    git(repository, "reset", "-q", "--hard", shared);
    git(repository, "checkout", "-q", "-b", "factory/original");
    const prHead = await commitFile(
      repository,
      ".factory.json",
      factoryJson({ checks: ["pr-head"] }),
      "pr head"
    );
    git(repository, "push", "-q", "origin", "factory/original");
    git(repository, "checkout", "-q", "main");
    const writes: string[] = [];
    const write = (name: string) => async () => {
      writes.push(name);
      throw new Error(`unexpected write: ${name}`);
    };
    const pullRequest = {
      number: 7,
      url: "https://example.invalid/pull/7",
      draft: true,
      state: "open",
      branch: "factory/original",
      head: prHead,
      baseBranch: "main",
      crossRepository: false,
      body: "Unmarked pull request description",
    };
    const tracker = {
      getPullRequest: async () => pullRequest,
      findPullRequest: write("findPullRequest"),
      createDraftPullRequest: write("createDraftPullRequest"),
      postReviewComment: write("postReviewComment"),
      markReady: write("markReady"),
    };
    const createWriters = async () => ({
      identity: { mode: "gh-fallback", login: null },
      tracker,
      publication: { git: {}, tracker },
      discussionReader: async () => [],
      report: { local: true },
    });
    const taskPath = await writeTask(root, {
      id: "review-7",
      input: {},
    });
    await body({
      args: [
        "run",
        "--task",
        taskPath,
        "--review-pr",
        "7",
        "--repo",
        repository,
        "--state-dir",
        stateDir,
      ],
      createWriters: fakeOf<CreateWriters>(createWriters),
      writes,
      stateDir,
      baseTip,
      branchPoint: shared,
      prHead,
    });
  });
}
