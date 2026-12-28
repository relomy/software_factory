import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { errorMessageText } from "../coordinator/error-output.ts";
import { resolveCommandLineToolsGit } from "../coordinator/host-git-tool.ts";
import { DISALLOWED_PROVIDER_ENV } from "../coordinator/provider-credentials.ts";
import { owningTestFileName } from "./run-unit-tests/owning-test-file.ts";
import { reportSpawns } from "./spawn-report.ts";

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
// tenth of it. A GitHub-hosted ubuntu-latest runner has 2 CPUs
// and finished in 293-343 s with 2 files at a time (515 s serially, 391-455 s
// with 3-8, which only adds contention and one timing flake). So hosts with
// fewer than 4 CPUs get a longer suite ceiling and at least 2 files at a time.
// node's own default is one fewer than the CPU count, which is 1 there.
const SMALL_HOST_CPUS = 4;
export function hostLimits(cpus = availableParallelism()) {
  return cpus < SMALL_HOST_CPUS
    ? { suiteTimeoutMs: 450_000, testConcurrency: Math.max(cpus, 2) }
    : { suiteTimeoutMs: 300_000, testConcurrency: Math.max(cpus - 1, 1) };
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

// On macOS /usr/bin/git is an xcode-select shim that costs about 3.4 ms of CPU
// per spawn against 1.7 ms for the real binary, and git is 92% of the suite's
// spawns. Run the real one directly: a symlink first on PATH. Git finds its
// helpers, templates and system config relative to the path it was started by,
// not the link's target, so the link sits in bin/ beside links to the tree's
// libexec/ and share/. Without them Apple git falls back to
// /Applications/Xcode.app, which the Seatbelt sandbox cannot read on a host
// with Xcode (the sandbox takes PATH from here but not the two variables below).
// Production's sandboxed paths resolve the same binary through
// resolveCommandLineToolsGit. Off darwin this changes nothing. On darwin a git
// that cannot be resolved or lacks either directory throws before any test
// starts, so a run never has a half-set environment or silently keeps the shim.
export function directGitEnv(
  root,
  {
    platform = process.platform,
    path = process.env.PATH,
    resolveGit = resolveCommandLineToolsGit,
  } = {},
) {
  if (platform !== "darwin") return {};
  const gitPath = resolveGit();
  const usr = dirname(dirname(realpathSync(gitPath)));
  const gitExecPath = join(usr, "libexec", "git-core");
  const gitTemplateDir = join(usr, "share", "git-core", "templates");
  for (const [name, dir] of [
    ["GIT_EXEC_PATH", gitExecPath],
    ["GIT_TEMPLATE_DIR", gitTemplateDir],
  ]) {
    if (!existsSync(dir)) {
      throw new Error(
        `Cannot run unit tests with git ${gitPath} directly: ${name} ${dir} does not exist`,
      );
    }
  }
  const linkedUsr = join(root, "git-usr");
  const binDir = join(linkedUsr, "bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(gitPath, join(binDir, "git"));
  for (const name of ["libexec", "share"]) {
    symlinkSync(join(usr, name), join(linkedUsr, name));
  }
  return {
    PATH: [binDir, path].filter(Boolean).join(delimiter),
    GIT_EXEC_PATH: gitExecPath,
    GIT_TEMPLATE_DIR: gitTemplateDir,
  };
}

// The git the tests run, resolved once per run: the Command Line Tools git on
// darwin (see directGitEnv), plain `git` elsewhere. A failure is kept, not
// thrown: directGitEnv throws it when a test needs the git.
function resolveTestGit() {
  if (process.platform !== "darwin") return { git: "git" };
  try {
    return { git: resolveCommandLineToolsGit() };
  } catch (error) {
    return { error };
  }
}

export async function runUnitTests(
  files,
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
  } = {},
) {
  const testGit = resolveTestGit();
  const parent = isolatedRootParent();
  // The sweep can take a while and creates nothing, so a signal during it ends
  // the process at once, before any root or suite exists.
  removeDeadRoots(parent, { suiteTimeoutMs, listEnvironmentTable });
  // The handlers stay from before the root exists until it has been removed, so
  // a repeated signal cannot end the process with the root still on disk.
  let runner;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    try {
      killTestTree(runner.pid, listProcesses);
    } catch (error) {
      console.error(`Unit suite cleanup failed: ${error.message}`);
    }
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let root;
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
  let deadline;
  try {
    mkdirSync(temporary);
    mkdirSync(home);
    mkdirSync(spawnCounts);
    // Tests commit with whatever identity git finds. A developer Mac derives one
    // from the account, but a hosted Linux runner has none ("Author identity
    // unknown"). Supply a global one. Several tests point HOME at their own
    // fixture, so it is named by GIT_CONFIG_GLOBAL rather than kept in HOME. A
    // fixture's own repository config still wins.
    const gitConfig = join(root, "gitconfig");
    writeFileSync(
      gitConfig,
      "[user]\n\tname = Factory Unit Tests\n\temail = unit-tests@example.invalid\n",
    );
    const childEnv = { ...process.env };
    for (const name of DISALLOWED_PROVIDER_ENV) delete childEnv[name];
    // A runner started by a test file counts on its own, not under that file.
    delete childEnv.FACTORY_SPAWN_COUNT_DIR;
    delete childEnv.FACTORY_SPAWN_COUNT_FILE;
    // The part label and counts file are this run's own: a nested runner would
    // otherwise print the label and overwrite the counts file.
    delete childEnv[SPAWN_PART_ENV];
    delete childEnv.FACTORY_SPAWN_COUNTS_FILE;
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
              if (testGit.error !== undefined) throw testGit.error;
              return testGit.git;
            },
          }),
        },
        detached: true,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      },
    );
    const startedAt = new Map();
    const fileDurations = [];
    runner.on("message", ({ file, active }) => {
      if (active) {
        startedAt.set(file, performance.now());
      } else if (startedAt.has(file)) {
        fileDurations.push({
          file,
          ms: performance.now() - startedAt.get(file),
        });
        startedAt.delete(file);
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

    const [status] = await once(runner, "close");
    // The one sweep, after every end: a normal finish, the deadline and both
    // signals all kill the runner, which closes here. A detached fixture
    // child outlives its test: it left the test's process group and, once
    // the parent exits, the tree walk can no longer reach it.
    sweepMarked(root, listEnvironmentTable);
    if (!stopped && fileDurations.length > 0) {
      const slowest = slowestFirst(fileDurations)
        .slice(0, SLOWEST_SHOWN)
        .map(({ file, ms }) => `${seconds(ms)} ${displayPath(file)}`);
      console.log(`slowest files: ${slowest.join(" · ")}`);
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
                  `spawn report: cannot resolve ${file}: ${error.message}; left out of the report`,
                );
                return [];
              }
            }),
            countsPath: spawnCountsPath,
            part: spawnPart,
          }).trimEnd(),
        );
      } catch (error) {
        console.error(`spawn report skipped: ${error.message}`);
      }
    }
    if (spawnLogDir !== undefined) {
      try {
        cpSync(spawnCounts, spawnLogDir, { recursive: true });
      } catch (error) {
        console.error(`spawn records not copied: ${error.message}`);
      }
    }
    return stopped ? 1 : (status ?? 1);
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
// A green run names the slowest few; a timeout lists every finished file, so a
// slow file shows up apart from a loaded host.
const SLOWEST_SHOWN = 5;

function slowestFirst(fileDurations) {
  return [...fileDurations].sort((a, b) => b.ms - a.ms);
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function displayPath(file) {
  return relative(process.cwd(), file);
}

// Fixtures put their repositories under TMPDIR and their writer App keys under HOME.
// The writer key guard rejects /tmp and /var/tmp (coordinator/writer-session.ts),
// and the checks sandbox mounts /tmp writable, which it refuses to overlap with a
// source repository. macOS tmpdir() is a per-user /var/folders path, so the root can
// live there. Linux tmpdir() is /tmp, so the root has to live in the account's real
// home directory instead.
// The parent is always a real path, so every run names its root, and the
// FACTORY_UNIT_RUN_ROOT marker the startup sweep looks for, the same way
// whatever spelling of TMPDIR (a symlink, /var against /private/var) it started with.
function isolatedRootParent() {
  const temporaryRoot = realpathSync(tmpdir());
  const rejected = ["/tmp", "/var/tmp"].map((path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  });
  return rejected.some(
    (path) => temporaryRoot === path || temporaryRoot.startsWith(path + sep),
  )
    ? realpathSync(userInfo().homedir)
    : temporaryRoot;
}

const ROOT_PREFIX = "factory-unit-tests-";
const MIN_DEAD_ROOT_AGE_MS = 3_600_000;

// A directory (not a symlink) owned by this user whose last change is older
// than minAge. A path that cannot be read is not old.
function isOldOwnedRoot(path, uid, now, minAge) {
  try {
    const stat = lstatSync(path);
    return (
      stat.isDirectory() &&
      (uid === undefined || stat.uid === uid) &&
      now - stat.mtimeMs > minAge
    );
  } catch {
    return false;
  }
}

// Removes the roots an earlier run left behind (SIGKILL, a crash, a reboot).
// Concurrent runs are normal, so a root is dead only when it is ours, older
// than an hour and than the suite timeout, and no live process names it.
// Nothing here changes the suite's result.
function removeDeadRoots(parent, { suiteTimeoutMs, listEnvironmentTable }) {
  try {
    const now = Date.now();
    const names = readdirSync(parent).filter((name) =>
      name.startsWith(ROOT_PREFIX),
    );
    if (names.length === 0) return;
    const minAge = Math.max(MIN_DEAD_ROOT_AGE_MS, suiteTimeoutMs);
    const uid = process.getuid?.();
    const old = names
      .map((name) => join(parent, name))
      .filter((path) => isOldOwnedRoot(path, uid, now, minAge));
    if (old.length === 0) return;
    let table;
    try {
      table = listEnvironmentTable();
    } catch (error) {
      console.error(
        `Unit suite stale root cleanup skipped: ${errorMessageText(error).trim().split("\n")[0]}`,
      );
      return;
    }
    for (const path of old) {
      if (table.includes(`${RUN_MARKER_ENV}=${path}`)) continue;
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (error) {
        console.error(
          `Unit suite stale root ${path} not removed: ${errorMessageText(error)}`,
        );
      }
    }
  } catch (error) {
    console.error(
      `Unit suite stale root cleanup failed: ${errorMessageText(error)}`,
    );
  }
}

function listProcessTable() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: 1000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Every process the runner starts inherits this variable, whatever group it
// is in, so a leftover is found by it after its parent has gone.
const RUN_MARKER_ENV = "FACTORY_UNIT_RUN_ROOT";

function listProcessTableWithEnvironment() {
  const args =
    process.platform === "darwin"
      ? ["-axwwEo", "pid=,pgid=,command="]
      : ["axewwo", "pid=,pgid=,args="];
  return execFileSync("/bin/ps", args, {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// One ps line of the whole table: pid, process group, then the command (and,
// with the environment listing, its environment).
export function parseProcessLine(line) {
  const groups = /^\s*(?<pid>\d+)\s+(?<pgid>\d+)\s+(?<rest>.*)$/u.exec(
    line,
  )?.groups;
  if (groups === undefined) return null;
  const { pid, pgid, rest } = groups;
  if (rest === undefined) return null;
  return { pid: Number(pid), pgid: Number(pgid), rest };
}

function sweepMarked(root, listEnvironmentTable) {
  let output;
  try {
    output = listEnvironmentTable();
  } catch (error) {
    console.error(
      `Unit suite leftover sweep skipped: ${errorMessageText(error).trim().split("\n")[0]}`,
    );
    return;
  }
  const marker = `${RUN_MARKER_ENV}=${root}`;
  for (const line of output.split("\n")) {
    const parsed = parseProcessLine(line);
    if (parsed === null || !parsed.rest.includes(marker)) continue;
    const { pid, pgid } = parsed;
    if (pid === process.pid) continue;
    try {
      // A group leader takes its group with it; any other process only itself.
      if (pgid === pid) killGroup(pid);
      else process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ESRCH"
      )) {
        console.error(
          `Unit suite leftover ${pid} not killed: ${errorMessageText(error)}`,
        );
      }
    }
  }
}

function killTestTree(pid, listProcesses) {
  if (pid === undefined) return;
  try {
    // Include fixture subprocesses that created their own process group.
    let output;
    try {
      output = listProcesses();
    } catch (error) {
      console.error(
        `Unit suite process tree walk skipped: ${errorMessageText(error).trim().split("\n")[0]}`,
      );
      return;
    }
    const children = new Map();
    for (const line of output.trim().split("\n")) {
      const [child, parent, group] = line.trim().split(/\s+/).map(Number);
      if (child === undefined || parent === undefined || group === undefined)
        continue;
      const siblings = children.get(parent) ?? [];
      siblings.push({ child, group });
      children.set(parent, siblings);
    }
    const groups = new Set();
    const descendants = [pid];
    for (const parent of descendants) {
      for (const { child, group } of children.get(parent) ?? []) {
        descendants.push(child);
        if (group !== pid) groups.add(group);
      }
    }
    for (const group of groups) killGroup(group);
  } finally {
    killGroup(pid);
  }
}

function killGroup(group) {
  try {
    process.kill(-group, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH"))
      throw error;
  }
}

const KNOWN_FLAGS = new Set(["--no-spawn-count"]);

// Only the flags above are accepted: any other `--*` argument would otherwise be
// dropped silently, where it used to reach node --test as a missing file.
export function parseArguments(argv) {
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
  let parsed;
  try {
    parsed = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message} (known: ${[...KNOWN_FLAGS].join(", ")})`);
    process.exit(2);
  }
  try {
    suiteTimeoutFromEnv();
    spawnPartFromEnv();
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  process.exitCode = await runUnitTests(parsed.files, {
    countSpawns: !parsed.flags.has("--no-spawn-count"),
  });
}
