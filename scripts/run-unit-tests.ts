import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { errorMessageText } from "../coordinator/error-output.ts";
import { DISALLOWED_PROVIDER_ENV } from "../coordinator/provider-credentials.ts";
import { directGitEnv, resolveTestGit } from "./run-unit-tests/direct-git.ts";
import {
  isolatedRootParent,
  removeDeadRoots,
  ROOT_PREFIX,
} from "./run-unit-tests/isolated-root.ts";
import { owningTestFileName } from "./run-unit-tests/owning-test-file.ts";
import {
  killTestTree,
  listProcessTable,
  listProcessTableWithEnvironment,
  parseProcessLine,
  RUN_MARKER_ENV,
  sweepMarked,
} from "./run-unit-tests/process-cleanup.ts";
import { reportSpawns } from "./spawn-report.ts";

// The mutation runner builds its test environment by the same rules.
export { directGitEnv, isolatedRootParent, parseProcessLine, ROOT_PREFIX };

const reporter = fileURLToPath(
  new URL("./test-summary-reporter.ts", import.meta.url),
);
const fetchGuard = new URL("./run-unit-tests/fetch-guard.ts", import.meta.url);
const spawnCounter = new URL(
  "./run-unit-tests/spawn-count-preload.ts",
  import.meta.url,
);

// The incident baseline took 71 s (slowest passing test 12.9 s).
// File barriers can legitimately wait 60 s, so leave room for setup and cleanup.
//
// The suite is CPU-bound (about 750 CPU-seconds, mostly spawned node and git
// processes), with no single slow file: the slowest when measured, the
// unattended writer tests (now coordinator/unattended-*.test.ts), was about a
// tenth of it. A GitHub-hosted ubuntu-latest runner has 4 CPUs: 4 files at a
// time ran about 9% faster there than node's default of one fewer, with no new
// failure (#1571). Earlier samples on 2 CPUs finished in 293-343 s with 2 files
// at a time (515 s serially, 391-455 s with 3-8, which only added contention and
// one timing flake). So hosts with fewer than 4 CPUs get a longer suite ceiling
// and at least 2 files at a time, hosts with 4 run one file per CPU, and larger
// ones keep node's default.
const SMALL_HOST_CPUS = 4;
export function hostLimits(cpus = availableParallelism()) {
  return cpus < SMALL_HOST_CPUS
    ? { suiteTimeoutMs: 450_000, testConcurrency: Math.max(cpus, 2) }
    : {
        suiteTimeoutMs: 300_000,
        testConcurrency: cpus === SMALL_HOST_CPUS ? cpus : cpus - 1,
      };
}

// FACTORY_UNIT_SUITE_TIMEOUT_MS, when set and not empty, replaces the
// host-derived suite timeout (hosted macOS runners sometimes need longer than
// the default). It must be a positive integer of milliseconds, at most
// MAX_TIMER_MS (setTimeout treats a larger delay as 1 ms): any other value
// throws, so a typo cannot silently fall back to the default.
const MAX_TIMER_MS = 2_147_483_647;
export const SUITE_TIMEOUT_ENV = "FACTORY_UNIT_SUITE_TIMEOUT_MS";
export function suiteTimeoutFromEnv(env = process.env) {
  const value = env[SUITE_TIMEOUT_ENV];
  if (value === undefined || value === "") return undefined;
  if (!/^[1-9][0-9]*$/u.test(value) || Number(value) > MAX_TIMER_MS) {
    throw new Error(
      `${SUITE_TIMEOUT_ENV} must be a positive integer of milliseconds, at most ${MAX_TIMER_MS}, got ${JSON.stringify(value)}`,
    );
  }
  return Number(value);
}

// FACTORY_SPAWN_PART, when set and not empty, is "<part> of <count>" with
// 1 <= part <= count; any other value throws.
export const SPAWN_PART_ENV = "FACTORY_SPAWN_PART";
export function spawnPartFromEnv(env = process.env) {
  const value = env[SPAWN_PART_ENV];
  if (value === undefined || value === "") return undefined;
  const match = /^([1-9][0-9]{0,8}) of ([1-9][0-9]{0,8})$/u.exec(value);
  if (match === null || Number(match[1]) > Number(match[2])) {
    throw new Error(
      `${SPAWN_PART_ENV} must be "<part> of <count>" with 1 <= part <= count, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export const LIST_FILE_TIMES_ENV = "FACTORY_LIST_FILE_TIMES";

interface RunUnitTestsOptions {
  testTimeoutMs?: number;
  suiteTimeoutMs?: number;
  testConcurrency?: number;
  listProcesses?: () => string;
  listEnvironmentTable?: () => string;
  countSpawns?: boolean;
  spawnCountsPath?: string;
  spawnLogDir?: string;
  spawnPart?: string;
  listFileTimes?: boolean;
}

// Tests commit with whatever identity git finds. A developer Mac derives one
// from the account, but a hosted Linux runner has none ("Author identity
// unknown"). Supply a global one. Several tests point HOME at their own
// fixture, so the caller names it by GIT_CONFIG_GLOBAL rather than keeping it
// in HOME. A fixture's own repository config still wins.
export function writeTestGitConfig(root: string) {
  const gitConfig = join(root, "gitconfig");
  writeFileSync(
    gitConfig,
    "[user]\n\tname = Factory Unit Tests\n\temail = unit-tests@example.invalid\n",
  );
  return gitConfig;
}

export async function runUnitTests(
  files: string[],
  {
    testTimeoutMs = 90_000,
    suiteTimeoutMs = suiteTimeoutFromEnv() ?? hostLimits().suiteTimeoutMs,
    testConcurrency = hostLimits().testConcurrency,
    listProcesses = listProcessTable,
    listEnvironmentTable = listProcessTableWithEnvironment,
    // Count the processes each test file starts and print the total
    // (docs/TESTING.md#spawn-counts). It only reports.
    countSpawns = true,
    // Where the per-file counts are written for a CI step to upload.
    spawnCountsPath = process.env.FACTORY_SPAWN_COUNTS_FILE ??
      join(process.cwd(), "spawn-counts.json"),
    // Keeps a copy of the raw records, which the isolated root otherwise takes with it.
    spawnLogDir = undefined,
    // "1 of 2" when the run is one half of a split suite: the total line then
    // reads `spawns (part 1 of 2): ...` (docs/TESTING.md#spawn-counts).
    spawnPart = spawnPartFromEnv(),
    // Name every file's time, with the CPU count and the files run at once,
    // in place of the slowest few. CI's unit parts set it (docs/ci.md).
    listFileTimes = process.env[LIST_FILE_TIMES_ENV] === "1",
  }: RunUnitTestsOptions = {},
) {
  const testGit = resolveTestGit();
  const parent = isolatedRootParent();
  // The sweep can take a while and creates nothing, so a signal during it ends
  // the process at once, before any root or suite exists.
  removeDeadRoots(parent, { suiteTimeoutMs, listEnvironmentTable });
  // The handlers stay from before the root exists until it has been removed, so
  // a repeated signal cannot end the process with the root still on disk.
  let runner: ChildProcess;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    try {
      killTestTree(runner.pid, listProcesses);
    } catch (error) {
      console.error(`Unit suite cleanup failed: ${errorMessageText(error)}`);
    }
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let root: string;
  try {
    root = mkdtempSync(join(parent, ROOT_PREFIX));
  } catch (error) {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    throw error;
  }
  const temporary = join(root, "tmp");
  const home = join(root, "home");
  const spawnCounts = join(root, "spawn-counts");
  let deadline: NodeJS.Timeout | undefined;
  try {
    mkdirSync(temporary);
    mkdirSync(home);
    mkdirSync(spawnCounts);
    const gitConfig = writeTestGitConfig(root);
    const childEnv = { ...process.env };
    for (const name of DISALLOWED_PROVIDER_ENV) delete childEnv[name];
    // A runner started by a test file counts on its own, not under that file.
    delete childEnv.FACTORY_SPAWN_COUNT_DIR;
    delete childEnv.FACTORY_SPAWN_COUNT_FILE;
    // The part label and counts file are this run's own: a nested runner would
    // otherwise print the label and overwrite the counts file.
    delete childEnv[SPAWN_PART_ENV];
    delete childEnv.FACTORY_SPAWN_COUNTS_FILE;
    delete childEnv[LIST_FILE_TIMES_ENV];
    runner = spawn(
      process.execPath,
      [
        "--test",
        `--test-timeout=${testTimeoutMs}`,
        `--test-concurrency=${testConcurrency}`,
        `--test-reporter=${reporter}`,
        "--test-reporter-destination=stdout",
        ...files,
      ],
      {
        env: {
          ...childEnv,
          // As GitHub Actions does, so a CI-only default (pnpm's frozen
          // lockfile) shows up locally too.
          CI: "true",
          GIT_CONFIG_GLOBAL: gitConfig,
          HOME: home,
          // Compiled TypeScript is cached per run, inside the isolated root, so
          // it is removed with the root and never shared with the host.
          NODE_COMPILE_CACHE: join(root, "compile-cache"),
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            `--import=${fetchGuard.href}`,
            countSpawns && `--import=${spawnCounter.href}`,
          ]
            .filter(Boolean)
            .join(" "),
          ...(countSpawns && { FACTORY_SPAWN_COUNT_DIR: spawnCounts }),
          [RUN_MARKER_ENV]: root,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
          ...directGitEnv(root, {
            path: childEnv.PATH,
            resolveGit: () => {
              if (testGit.git === undefined) throw testGit.error;
              return testGit.git;
            },
          }),
        },
        detached: true,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      },
    );
    const startedAt = new Map<string, number>();
    const fileDurations: FileDuration[] = [];
    runner.on("message", ({ file, active }: FileActivity) => {
      if (active) {
        startedAt.set(file, performance.now());
      } else {
        const start = startedAt.get(file);
        if (start !== undefined) {
          fileDurations.push({ file, ms: performance.now() - start });
          startedAt.delete(file);
        }
      }
    });

    deadline = setTimeout(() => {
      const now = performance.now();
      const running = [...startedAt]
        .map(
          ([file, start]) => `${displayPath(file)} (${seconds(now - start)})`,
        )
        .sort();
      const durations = slowestFirst(fileDurations).map(
        ({ file, ms }) => `  ${seconds(ms)}  ${displayPath(file)}`,
      );
      const header =
        durations.length > 0
          ? `Finished files, slowest first:\n${durations.join("\n")}\n`
          : "";
      console.error(
        `\n${header}Unit suite exceeded ${suiteTimeoutMs} ms. Still running: ${running.join(", ") || "(no test files reported)"}`,
      );
      stop();
    }, suiteTimeoutMs);

    const closed: unknown[] = await once(runner, "close");
    const [status] = closed;
    // The one sweep, after every end: a normal finish, the deadline and both
    // signals all kill the runner, which closes here. A detached fixture
    // child outlives its test: it left the test's process group and, once
    // the parent exits, the tree walk can no longer reach it.
    sweepMarked(root, listEnvironmentTable);
    if (!stopped && fileDurations.length > 0) {
      const label = listFileTimes
        ? `file times (${availableParallelism()} CPUs, ${testConcurrency} at once)`
        : "slowest files";
      const shown = slowestFirst(fileDurations)
        .slice(0, listFileTimes ? undefined : SLOWEST_SHOWN)
        .map(({ file, ms }) => `${seconds(ms)} ${displayPath(file)}`);
      console.log(`${label}: ${shown.join(" · ")}`);
    }
    // Counting and reporting never decide the result: a failure here is one
    // warning line, and the suite's status stands.
    if (countSpawns && !stopped) {
      try {
        console.log(
          reportSpawns({
            dir: spawnCounts,
            // The name the preload gives the file, from the same function.
            // A file that cannot be resolved is left out, with a warning naming it.
            files: files.flatMap((file) => {
              try {
                return [owningTestFileName(resolve(file))];
              } catch (error) {
                console.error(
                  `spawn report: cannot resolve ${file}: ${errorMessageText(error)}; left out of the report`,
                );
                return [];
              }
            }),
            countsPath: spawnCountsPath,
            part: spawnPart,
          }).trimEnd(),
        );
      } catch (error) {
        console.error(`spawn report skipped: ${errorMessageText(error)}`);
      }
    }
    if (spawnLogDir !== undefined) {
      try {
        cpSync(spawnCounts, spawnLogDir, { recursive: true });
      } catch (error) {
        console.error(`spawn records not copied: ${errorMessageText(error)}`);
      }
    }
    if (stopped) return 1;
    return typeof status === "number" ? status : 1;
  } finally {
    clearTimeout(deadline);
    try {
      rmSync(root, { recursive: true, force: true });
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  }
}

// Wall time per test file, from the reporter's dequeue and complete messages.
// A green run names the slowest few, or all with listFileTimes; a timeout
// lists every finished file, so a slow file shows up apart from a loaded host.
const SLOWEST_SHOWN = 5;

// What the reporter sends the runner as a test file starts and ends.
interface FileActivity {
  file: string;
  active: boolean;
}

interface FileDuration {
  file: string;
  ms: number;
}

function slowestFirst(fileDurations: FileDuration[]) {
  return [...fileDurations].sort((a, b) => b.ms - a.ms);
}

function seconds(ms: number) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function displayPath(file: string) {
  return relative(process.cwd(), file);
}

const KNOWN_FLAGS = new Set(["--no-spawn-count"]);

// Only the flags above are accepted: any other `--*` argument would otherwise be
// dropped silently, where it used to reach node --test as a missing file.
export function parseArguments(argv: string[]) {
  const unknown = argv.find(
    (argument) => argument.startsWith("--") && !KNOWN_FLAGS.has(argument),
  );
  if (unknown !== undefined) throw new Error(`Unknown option ${unknown}`);
  return {
    files: argv.filter((argument) => !argument.startsWith("--")),
    flags: new Set(argv.filter((argument) => argument.startsWith("--"))),
  };
}

if (import.meta.main) {
  let parsed: ReturnType<typeof parseArguments>;
  try {
    parsed = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(
      `${errorMessageText(error)} (known: ${[...KNOWN_FLAGS].join(", ")})`,
    );
    process.exit(2);
  }
  try {
    suiteTimeoutFromEnv();
    spawnPartFromEnv();
  } catch (error) {
    console.error(errorMessageText(error));
    process.exit(2);
  }
  process.exitCode = await runUnitTests(parsed.files, {
    countSpawns: !parsed.flags.has("--no-spawn-count"),
  });
}
