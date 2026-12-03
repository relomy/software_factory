// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import type { MainDeps } from "./cli-config-fixtures.ts";
import { gitChildEnv } from "./git-env.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export type RunContext = {
  currentHead: string;
  head: string;
  runRepository: { repositoryPath: string; taskRef: string };
};
type Handlers = Record<string, (context: RunContext) => unknown>;
type SourcePaths = {
  root: string;
  source: string;
  taskPath: string;
  stateDir: string;
  args: (...extra: string[]) => string[];
};

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

export async function withSource(body: (paths: SourcePaths) => Promise<void>) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-cli-independent-task-"))
  );
  try {
    const source = createScratchRepo(join(root, "source"));
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] })
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({ id: "task-one", request: "Do it.", input: { head } })
    );
    const stateDir = join(root, "state");
    await body({
      root,
      source,
      taskPath,
      stateDir,
      args: (...extra: string[]) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--state-dir",
        stateDir,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        join(root, "codex"),
        "--branch",
        "factory/task-one",
        ...extra,
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function quiet(args: string[], deps?: MainDeps) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await main(args, deps);
  } finally {
    console.log = log;
    console.error = error;
  }
}

// A phase runner that records the context each phase was given.
export function runners(handlers: Handlers = {}) {
  const phases: { phase: string; context: RunContext }[] = [];
  return {
    phases,
    createPhaseRunner: async () => ({
      async run(phase: string, context: RunContext) {
        phases.push({ phase, context });
        if (handlers[phase]) return handlers[phase](context);

        if (phase === "implementation")
          return { result: "implemented", head: context.currentHead };
        if (phase === "checks") return { result: "passed" };
        return { result: "approved", reviewedHead: context.currentHead };
      },
    }),
  };
}

export const readState = async (stateDir: string) =>
  JSON.parse(await readFile(join(stateDir, "task-one.json"), "utf8"));
