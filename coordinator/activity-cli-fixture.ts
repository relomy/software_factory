// Shared fixture of the direct issue activity tests (`activity-cli*.test.ts`): a source checkout under a
// temporary home, the CLI run with captured output, and an injected phase runner. Not a test file.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { gitChildEnv } from "./git-env.ts";
import { text } from "./shape-parsers.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { RunOptions } from "./cli-options.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const LABEL = "agent:in-progress";

/** What a test body receives: the source checkout, the Codex home and the state directories. */
export interface CliFixture {
  root: string;
  source: string;
  codexHome: string;
  canonical: string;
  alternate: string;
}

/** A CLI run's captured output, its exit code and what it threw. */
export interface CliLines {
  out: string[];
  err: string[];
  code?: number;
  thrown?: unknown;
}

/** The part of a phase context this runner reads. */
interface RunnerContext {
  runRepository: { repositoryPath: string };
  currentHead?: string;
}

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: gitChildEnv(),
  }).trim();

export async function withFixture(
  body: (fixture: CliFixture) => Promise<void>
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-act-cli-"))
  );
  const home = process.env.HOME;
  try {
    const source = createScratchRepo(join(root, "source"));
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    // The canonical directory is derived from the home directory: point it at the fixture.
    process.env.HOME = join(root, "home");
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await body({
      root,
      source,
      codexHome,
      canonical,
      alternate: join(root, "alt"),
    });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

export const issue = async () => ({
  title: "Add it",
  body: "Please",
  comments: [],
});

export function phaseRunnerFactory(seen: string[] = []) {
  return async (options: RunOptions) => ({
    async run(phase: string, context: RunnerContext) {
      seen.push(phase);
      const repository = context.runRepository.repositoryPath;
      if (phase === "implementation") {
        git(repository, "checkout", "-q", text(options.branch, "branch"));
        git(repository, "commit", "-q", "--allow-empty", "-m", "feat: x");
        return {
          result: "implemented",
          head: git(repository, "rev-parse", "HEAD"),
        };
      }
      if (phase === "checks") return { result: "passed" };
      return { result: "approved", reviewedHead: context.currentHead };
    },
  });
}

export async function runCli(args: string[], deps: MainDependencies) {
  const lines: CliLines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await main(args, deps);
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

export const sandcastle = (fixture: CliFixture) => [
  "--runner",
  "sandcastle",
  "--model",
  "m",
  "--codex-home",
  fixture.codexHome,
];
