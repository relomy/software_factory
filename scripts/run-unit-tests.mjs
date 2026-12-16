import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { resolveCommandLineToolsGit } from "../coordinator/host-git-tool.ts";
import { DISALLOWED_PROVIDER_ENV } from "../coordinator/provider-credentials.ts";
import { owningTestFileName } from "./run-unit-tests/owning-test-file.ts";
import {
  NOT_COMPARABLE,
  checkSpawns,
  SPAWN_ALLOWANCE_PATH,
  treeState,
} from "./spawn-report.ts";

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

// On macOS /usr/bin/git is an xcode-select shim that costs about 3.4 ms of CPU
// per spawn against 1.7 ms for the real binary, and git is 92% of the suite's
// spawns. Run the real one directly: a symlink dir first on PATH, plus the two
// locations git finds relative to its own real path (a bare symlink failed 32
// tests). Production's sandboxed paths resolve the same binary through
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
  const binDir = join(root, "git-bin");
  mkdirSync(binDir);
  symlinkSync(gitPath, join(binDir, "git"));
  return {
    PATH: [binDir, path].filter(Boolean).join(delimiter),
    GIT_EXEC_PATH: gitExecPath,
    GIT_TEMPLATE_DIR: gitTemplateDir,
  };
}

// The git the tests run, resolved once per run: the Command Line Tools git on
// darwin (see directGitEnv), plain `git` elsewhere. A failure is kept, not
// thrown: the tree check then reads "unknown" and directGitEnv throws it.
function resolveTestGit() {
  if (process.platform !== "darwin") return { git: "git" };
  try {
    return { git: resolveCommandLineToolsGit() };
  } catch (error) {
    return { error };
  }
}

// Whether the checkout has uncommitted changes, asked of the git the tests use,
// not the xcode-select shim first on PATH. "unknown" when that git cannot be
// resolved or cannot answer.
export function checkoutState(resolution, cwd = process.cwd()) {
  return resolution.error === undefined
    ? treeState(cwd, resolution.git)
    : "unknown";
}

export async function runUnitTests(
  files,
  {
    testTimeoutMs = 90_000,
    suiteTimeoutMs = hostLimits().suiteTimeoutMs,
    testConcurrency = hostLimits().testConcurrency,
    listProcesses = listProcessTable,
    // Count the processes each test file starts and print the report against
    // the allowance (docs/TESTING.md#spawn-counts). On a clean tree the check fails the run.
    countSpawns = true,
    updateSpawnAllowance = false,
    spawnAllowancePath = SPAWN_ALLOWANCE_PATH,
    // Keeps a copy of the raw records, which the isolated root otherwise takes with it.
    spawnLogDir = undefined,
  } = {},
) {
  // Read before any test runs, so what tests create does not count.
  const testGit = resolveTestGit();
  const tree = countSpawns ? checkoutState(testGit) : "clean";
  // The allowance is the clean-tree baseline: never rewrite it from anything else.
  if (updateSpawnAllowance && tree !== "clean") {
    console.error(
      `Refusing --update-spawn-allowance: the checkout is not known to be clean (${NOT_COMPARABLE[tree]}). Run it from a full run on a clean tree.`,
    );
    return 1;
  }
  const root = mkdtempSync(join(isolatedRootParent(), "factory-unit-tests-"));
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
    const runner = spawn(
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

    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const [status] = await once(runner, "close");
      if (!stopped && fileDurations.length > 0) {
        const slowest = slowestFirst(fileDurations)
          .slice(0, SLOWEST_SHOWN)
          .map(({ file, ms }) => `${seconds(ms)} ${displayPath(file)}`);
        console.log(`slowest files: ${slowest.join(" · ")}`);
      }
      // On a clean tree the spawn check decides the result: a file over its
      // allowance, or a counter or report that cannot do its job, fails the
      // run, so a broken counter cannot switch the gate off. On a tree that is
      // not clean nothing is comparable and a failure is one warning line.
      const spawnCheckEnforced = tree === "clean" && !updateSpawnAllowance;
      let spawnCheckFailed = false;
      if (countSpawns && !stopped) {
        try {
          // The name the preload gives the file, from the same function.
          // A file that cannot be resolved is left out, with a line naming it.
          const owningNames = [];
          for (const file of files) {
            try {
              owningNames.push(owningTestFileName(resolve(file)));
            } catch (error) {
              console.error(
                `spawn report: cannot resolve ${file}: ${error.message}; left out of the report`,
              );
              if (spawnCheckEnforced) spawnCheckFailed = true;
            }
          }
          const check = checkSpawns({
            dir: spawnCounts,
            files: owningNames,
            allowancePath: spawnAllowancePath,
            update: updateSpawnAllowance,
            tree,
          });
          console.log(check.report.trimEnd());
          if (check.failed) spawnCheckFailed = true;
        } catch (error) {
          console.error(`spawn report skipped: ${error.message}`);
          if (spawnCheckEnforced) spawnCheckFailed = true;
        }
      }
      // The raw records are a diagnostic copy, not part of the check, so
      // failing to copy them stays a warning even on a clean tree.
      if (spawnLogDir !== undefined) {
        try {
          cpSync(spawnCounts, spawnLogDir, { recursive: true });
        } catch (error) {
          console.error(`spawn records not copied: ${error.message}`);
        }
      }
      if (stopped) return 1;
      return (status ?? 1) === 0 && spawnCheckFailed ? 1 : (status ?? 1);
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  } finally {
    clearTimeout(deadline);
    rmSync(root, { recursive: true, force: true });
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
    ? userInfo().homedir
    : tmpdir();
}

function listProcessTable() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: 1000,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
        `Unit suite process tree walk skipped: ${error.message.trim().split("\n")[0]}`,
      );
      return;
    }
    const children = new Map();
    for (const line of output.trim().split("\n")) {
      const [child, parent, group] = line.trim().split(/\s+/).map(Number);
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
    if (error.code !== "ESRCH") throw error;
  }
}

const KNOWN_FLAGS = new Set(["--no-spawn-count", "--update-spawn-allowance"]);

// Only the flags above are accepted: any other `--*` argument would otherwise be
// dropped silently, where it used to reach node --test as a missing file.
export function parseArguments(argv) {
  const unknown = argv.find(
    (argument) => argument.startsWith("--") && !KNOWN_FLAGS.has(argument),
  );
  if (unknown !== undefined) throw new Error(`Unknown option ${unknown}`);
  if (
    argv.includes("--no-spawn-count") &&
    argv.includes("--update-spawn-allowance")
  ) {
    throw new Error(
      "--update-spawn-allowance needs the spawn counts that --no-spawn-count turns off",
    );
  }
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
  process.exitCode = await runUnitTests(parsed.files, {
    countSpawns: !parsed.flags.has("--no-spawn-count"),
    updateSpawnAllowance: parsed.flags.has("--update-spawn-allowance"),
  });
}
