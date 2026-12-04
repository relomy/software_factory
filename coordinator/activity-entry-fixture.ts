// Shared fixture of the `activity-entry-*.test.ts` files: a source checkout with a manual task file under a
// temporary home, the CLI run with captured output, and injected phase runners and label transport. Not a test file.
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { gitChildEnv } from "./git-env.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { PhaseRunner } from "./run-task-types.ts";
import type {
  FakeTracker,
  SavedRepairRecord,
} from "./activity-repair-typed-fixtures.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const LABEL = "agent:in-progress";

/** What a test body receives: the source checkout, its manual task file and the CLI arguments that run it. */
export interface EntryFixture {
  root: string;
  source: string;
  head: string;
  canonical: string;
  taskPath: string;
  writeTask: (input?: Record<string, unknown>) => Promise<void>;
  alternate: string;
  statePath: (directory?: string) => string;
  args: (...extra: string[]) => string[];
}

/** A CLI run's captured output, its exit code and what it threw. */
export interface EntryLines {
  out: string[];
  err: string[];
  code?: number;
  thrown?: unknown;
}

/** The repository and issue a label transport is built for. */
export interface TransportRequest {
  repo: string;
  issue: number;
}

/** The dependencies a test injects into `main`: a phase runner, which may be returned synchronously, and fakes. */
export interface EntryDependencies {
  createPhaseRunner?: () => PhaseRunner | Promise<PhaseRunner>;
  createActivityTracker?: (request: TransportRequest) => Promise<unknown>;
  createWriters?: () => Promise<never>;
}

/** The part of a phase context these runners and their handlers read. */
interface EntryContext {
  currentHead?: string;
  readyForFirstTurn: () => Promise<void>;
}

/** A saved run record, or the manual task file, as the entry tests read them. */
type EntryRecord = SavedRepairRecord & { input?: { sourceIssue?: unknown } };

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: gitChildEnv(),
  }).trim();

export async function withFixture(
  body: (fixture: EntryFixture) => Promise<void>,
  { sourceIssue = { repo: "o/r", issue: 7 } }: { sourceIssue?: unknown } = {}
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-act-entry-"))
  );
  const home = process.env.HOME;
  try {
    const source = createScratchRepo(join(root, "source"));
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(
      join(source, ".factory.json"),
      JSON.stringify({ checks: ["true"], setup: ["true"] })
    );
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const head = git(source, "rev-parse", "HEAD");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    process.env.HOME = join(root, "home");
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    const taskPath = join(root, "task.json");
    const writeTask = (input: Record<string, unknown> = {}) =>
      writeFile(
        taskPath,
        JSON.stringify({
          id: "manual-one",
          title: "Manual",
          request: "Do it.",
          input: { head, ...(sourceIssue ? { sourceIssue } : {}), ...input },
        })
      );
    await writeTask();
    await body({
      root,
      source,
      head,
      canonical,
      taskPath,
      writeTask,
      alternate: join(root, "alt"),
      statePath: (directory = canonical) => join(directory, "manual-one.json"),
      args: (...extra) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        codexHome,
        "--branch",
        "factory/manual-one",
        ...extra,
      ],
    });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

export async function runCli(args: string[], deps: EntryDependencies) {
  const lines: EntryLines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await main(args, {
      coordinatorIdentity,
      ...deps,
    } as MainDependencies);
  } catch (caught) {
    lines.thrown = caught;
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

// A phase runner recording the phases it ran; `handlers` override a phase's result.
// `reportsReadiness` makes it announce readiness itself, as the production runner does after its own pre-work.
export function runners(
  handlers: Partial<Record<string, (context: EntryContext) => unknown>> = {},
  { reportsReadiness = false } = {}
) {
  const phases: string[] = [];
  return {
    phases,
    createPhaseRunner: () => ({
      ...(reportsReadiness ? { reportsReadiness: true } : {}),
      async run(phase: string, context: EntryContext) {
        phases.push(phase);
        if (handlers[phase]) return handlers[phase](context);

        if (phase === "implementation")
          return { result: "implemented", head: context.currentHead };
        if (phase === "checks") return { result: "passed" };
        return { result: "approved", reviewedHead: context.currentHead };
      },
    }),
  };
}

// Dependencies for a run: the lazily built label transport is reported through `built`.
export function dependencies({
  tracker,
  phaseRunner = runners(),
  built = [],
}: {
  tracker: FakeTracker;
  phaseRunner?: ReturnType<typeof runners>;
  built?: TransportRequest[];
}) {
  return {
    createPhaseRunner: phaseRunner.createPhaseRunner,
    createActivityTracker: async (request: TransportRequest) => {
      built.push(request);
      return {
        tracker,
        identity: { mode: "gh-fallback", login: "operator" },
      };
    },
    createWriters: async () => {
      throw new Error("a task-file run builds no report writers");
    },
  };
}

export const readJson = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as EntryRecord;

export const checksFailed = () =>
  runners({ checks: () => ({ result: "failed", findings: ["red"] }) });
