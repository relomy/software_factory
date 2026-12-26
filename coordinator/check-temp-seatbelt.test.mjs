// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without python3 or Command Line Tools Git.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import { processToolsSkipReason } from "./test-capabilities.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";
import {
  pnpmAvailable,
  writeFileDependencyProject,
} from "../scripts/test-support/pnpm-fixture.ts";

// GitHub macOS runners ship Git via Xcode, not Command Line Tools, so the runner's default resolver throws there.
function commandLineToolsGitAvailable() {
  try {
    resolveCommandLineToolsGit();
    return true;
  } catch {
    return false;
  }
}

function skipReason() {
  if (!seatbeltAvailable()) return "Seatbelt unavailable";
  if (!commandLineToolsGitAvailable())
    return "Command Line Tools Git unavailable (xcrun resolves Git elsewhere, e.g. Xcode)";
  return false;
}

function seatbeltAvailable() {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" },
    );
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// A python child that clears its environment and runs from "/" like capture_workflow's provider command.
const scrubbedChild = (code) =>
  `cd / && env -i PATH="$PATH" python3 -c ${JSON.stringify(code)}`;

test(
  "a check whose child clears its environment can create temp files, but cannot write outside the task area and /tmp",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-check-temp-test-")),
    );
    let runner;
    try {
      const source = join(root, "app");
      const codexHome = join(root, "codex-home");
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "fixture");
      const head = git(source, "rev-parse", "main");
      await mkdir(codexHome, { mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });

      const outside = join(root, "outside.txt");
      runner = new SandcastlePhaseRunner({
        task: { id: "check-temp", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/check-temp",
        model: "none",
        codexHome,
        checks: [
          scrubbedChild(
            "import tempfile; d = tempfile.TemporaryDirectory(prefix='factory-'); open(d.name + '/f', 'w').write('x'); d.cleanup()",
          ),
          `sh -c "! touch ${outside} 2>/dev/null"`,
          'sh -c "! touch /var/tmp/factory-check-temp-denied 2>/dev/null"',
          // The /usr/bin/git shim of a child with a scrubbed PATH must not write its xcrun cache noise to stderr.
          `sh -c 'test -z "$(env -i PATH=/usr/bin:/bin git rev-parse HEAD 2>&1 >/dev/null)"'`,
        ],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      const result = await runner.run("checks", { currentHead: head });
      assert.equal(result.result, "passed", JSON.stringify(result.findings));
      // The model-phase sandbox on the same worktree cannot list, let alone write, the host /tmp.
      const listing = await runner.sandbox.exec("ls /tmp");
      assert.notEqual(listing.exitCode, 0);
      assert.match(listing.stderr, /Operation not permitted/);
      await assert.rejects(stat(outside), { code: "ENOENT" });
      await assert.rejects(stat("/var/tmp/factory-check-temp-denied"), {
        code: "ENOENT",
      });
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function xdgFixture(root, { pnpm, dotnet = false }) {
  const source = join(root, "app");
  const codexHome = join(root, "codex-home");
  createScratchRepo(source);
  await writeFile(join(source, ".gitignore"), ".sandcastle/\nnode_modules/\n");
  if (pnpm) writeFileDependencyProject(source);
  if (dotnet) {
    await writeFile(join(source, ".gitignore"), ".sandcastle/\nobj/\nbin/\n");
    await writeFile(join(source, "probe.csproj"), dotnetProject);
  }
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "fixture");
  const head = git(source, "rev-parse", "main");
  await mkdir(codexHome, { mode: 0o700 });
  await chmod(codexHome, 0o700);
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  return { source, codexHome, head };
}

const dotnetProject =
  '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n';

function dotnetAvailable() {
  try {
    execFileSync("dotnet", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const lockProbe = [
  "import fcntl, os, sys",
  "d = os.path.join(os.environ['XDG_RUNTIME_DIR'], 'pnpm-style-locks')",
  "os.mkdir(d)",
  "f = open(os.path.join(d, 'lock'), 'w')",
  "fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)",
].join("; ");

test(
  "the model sandbox has a private owner-only XDG_RUNTIME_DIR it can lock under, while /tmp stays denied",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-xdg-seatbelt-test-")),
    );
    let runner;
    try {
      const { source, codexHome, head } = await xdgFixture(root, {
        pnpm: false,
      });
      runner = new SandcastlePhaseRunner({
        task: { id: "xdg-runtime", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/xdg-runtime",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      await runner.run("checks", { currentHead: head });
      const probe = await runner.sandbox.exec(
        `printf '%s\\n' "$XDG_RUNTIME_DIR"; stat -f '%u %Lp' "$XDG_RUNTIME_DIR"; python3 -c ${JSON.stringify(lockProbe)} && echo locked`,
      );
      assert.equal(probe.exitCode, 0, probe.stderr);
      const [directory, owner, locked] = probe.stdout.trim().split("\n");
      assert.equal(directory, join(root, "runtime", "xdg-runtime"));
      assert.equal(owner, `${process.getuid()} 700`);
      assert.equal(locked, "locked");
      const listing = await runner.sandbox.exec("ls /tmp");
      assert.notEqual(listing.exitCode, 0);
      assert.match(listing.stderr, /Operation not permitted/);
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "a frozen pnpm install runs as setup in the model sandbox and again in the checks sandbox with /tmp denied",
  {
    skip: skipReason() || (pnpmAvailable() ? false : "pnpm unavailable"),
    timeout: 180_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-pnpm-seatbelt-test-")),
    );
    let runner;
    try {
      const { source, codexHome, head } = await xdgFixture(root, {
        pnpm: true,
      });
      runner = new SandcastlePhaseRunner({
        task: { id: "pnpm-xdg", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/pnpm-xdg",
        model: "none",
        codexHome,
        setup: ["pnpm install --frozen-lockfile"],
        checks: ["test -d node_modules/dep", "pnpm install --frozen-lockfile"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      const result = await runner.run("checks", { currentHead: head });
      assert.equal(result.result, "passed", JSON.stringify(result.findings));
      const listing = await runner.sandbox.exec("ls /tmp");
      assert.notEqual(listing.exitCode, 0);
      assert.match(listing.stderr, /Operation not permitted/);
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "a dotnet restore runs as setup in the model sandbox with the home directory denied and writes only the task-owned dotnet paths",
  {
    skip: skipReason() || (dotnetAvailable() ? false : "dotnet unavailable"),
    timeout: 240_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-dotnet-seatbelt-test-")),
    );
    let runner;
    try {
      const { source, codexHome, head } = await xdgFixture(root, {
        pnpm: false,
        dotnet: true,
      });
      runner = new SandcastlePhaseRunner({
        task: { id: "dotnet-home", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/dotnet-home",
        model: "none",
        codexHome,
        setup: ["dotnet restore probe.csproj"],
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      const result = await runner.run("checks", { currentHead: head });
      assert.equal(result.result, "passed", JSON.stringify(result.findings));
      // The sandbox's $HOME is a scratch directory it may read, so probe the operator's real home. The test runner
      // sets HOME to a temp directory, hence userInfo() rather than homedir().
      const home = await runner.sandbox.exec(`ls '${userInfo().homedir}'`);
      assert.notEqual(home.exitCode, 0, "the home directory must be denied");
      const cliHome = join(root, "cache", "dotnet", "cli-home");
      // A package-free restore creates only the CLI home: it needs no package, so the NuGet packages and
      // http-cache directories are neither written nor asserted. Without the dotnet env this path stays empty.
      await stat(join(cliHome, ".dotnet"));
      await stat(join(cliHome, ".nuget"));
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

// Three package-free projects, two of which reference the first: a restore or build of them starts MSBuild worker
// nodes, which a single project never does.
async function multiProjectFixture(root) {
  const source = join(root, "app");
  const codexHome = join(root, "codex-home");
  createScratchRepo(source);
  await writeFile(join(source, ".gitignore"), ".sandcastle/\nobj/\nbin/\n");
  const project = (references = "") =>
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>${references}</Project>\n`;
  for (const name of ["a", "b", "c"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
    await mkdir(join(source, name));
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
    await writeFile(
      join(source, name, `${name}.csproj`),
      project(
        name === "a"
          ? ""
          : '<ItemGroup><ProjectReference Include="../a/a.csproj" /></ItemGroup>',
      ),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
    await writeFile(
      join(source, name, "Class.cs"),
      `public class ${name.toUpperCase()}Class {}\n`,
    );
  }
  await writeFile(
    join(source, "s.slnx"),
    '<Solution><Project Path="a/a.csproj" /><Project Path="b/b.csproj" /><Project Path="c/c.csproj" /></Solution>\n',
  );
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "fixture");
  const head = git(source, "rev-parse", "main");
  await mkdir(codexHome, { mode: 0o700 });
  await chmod(codexHome, 0o700);
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  return { source, codexHome, head };
}

const shellQuote = (text) => `'${text.replaceAll("'", String.raw`'\''`)}'`;

// Runs `command` under a wall-clock limit, in its own process group so a hung MSBuild is killed with its children.
const limited = (seconds, command) => {
  const script = [
    "import os, signal, subprocess, sys",
    "p = subprocess.Popen(['sh', '-c', sys.argv[1]], start_new_session=True)",
    "try:",
    `    sys.exit(p.wait(timeout=${seconds}))`,
    "except subprocess.TimeoutExpired:",
    "    os.killpg(p.pid, signal.SIGKILL)",
    "    sys.exit(124)",
  ].join("\n");
  return `python3 -c ${shellQuote(script)} ${shellQuote(command)}`;
};

// MSBUILDNODEHANDSHAKESALT is part of MSBuild's handshake and of its server's socket name, and child processes inherit
// it, so a test with its own salt shares no node or build server with another build and can tell its processes apart.
const processesWithSalt = (salt) =>
  execFileSync("ps", ["-axwwE", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter((words) => words.includes(`MSBUILDNODEHANDSHAKESALT=${salt}`))
    .map(([pid]) => Number(pid));

// The MSBuild node (MSBuild<pid>) and build server (MSBuildServer-<hash>, which `dotnet build` uses by default on
// 11.0.101 and not on 10.0.405) sockets that these processes hold open: `lsof -Fn` writes each name on an "n" line.
const msbuildSockets = (pids) => {
  if (pids.length === 0) return [];
  let output;
  try {
    output = execFileSync(
      "/usr/sbin/lsof",
      ["-a", "-U", "-p", pids.join(","), "-Fn"],
      { encoding: "utf8" },
    );
  } catch (error) {
    // lsof exits 1 when one of the processes has gone or has no socket, and still lists the others.
    if (
      !(error instanceof Error && "status" in error && "stdout" in error) ||
      error.status !== 1
    )
      throw error;
    output = String(error.stdout);
  }
  const names = output.split("\n").map((line) => line.slice(1));
  return [...new Set(names.filter((name) => name.startsWith("/tmp/MSBuild")))];
};

test(
  "in the real profile with no /tmp, multi-project restore, build and test hang without the dotnet shim and pass with it",
  {
    skip: skipReason() || (dotnetAvailable() ? false : "dotnet unavailable"),
    timeout: 400_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-dotnet-nodes-test-")),
    );
    let runner;
    try {
      const { source, codexHome, head } = await multiProjectFixture(root);
      runner = new SandcastlePhaseRunner({
        task: { id: "dotnet-nodes", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/dotnet-nodes",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      await runner.run("checks", { currentHead: head });
      const listing = await runner.sandbox.exec("ls /tmp");
      assert.notEqual(
        listing.exitCode,
        0,
        "the model sandbox must have no /tmp",
      );
      const realDotnet = execFileSync("sh", ["-c", "command -v dotnet"], {
        encoding: "utf8",
      }).trim();
      // The shim is first on the sandbox PATH; the real binary by its own path is the "without the shim" case.
      const via = await runner.sandbox.exec("command -v dotnet");
      assert.equal(
        via.stdout.trim(),
        join(root, "cache", "dotnet", "bin", "dotnet"),
      );
      for (const verb of ["restore", "build", "test"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
        const without = await runner.sandbox.exec(
          limited(45, `'${realDotnet}' ${verb} s.slnx`),
        );
        assert.equal(
          without.exitCode,
          124,
          `${verb} without the shim: ${without.stdout}${without.stderr}`,
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
        const shimmed = await runner.sandbox.exec(
          limited(120, `dotnet ${verb} s.slnx`),
        );
        assert.equal(
          shimmed.exitCode,
          0,
          `${verb} with the shim: ${shimmed.stdout}${shimmed.stderr}`,
        );
      }
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "in the real profile a sandboxed dotnet build does not connect to an MSBuild node or server started outside",
  {
    skip:
      skipReason() ||
      (dotnetAvailable()
        ? (processToolsSkipReason() ?? false)
        : "dotnet unavailable"),
    timeout: 400_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-dotnet-outside-test-")),
    );
    const salt = `factory-test-${basename(root)}`;
    let runner;
    let sockets = [];
    try {
      const { source, codexHome, head } = await multiProjectFixture(root);
      // Outside the sandbox, a parallel build with node reuse leaves worker nodes, and from .NET 11 a build server,
      // listening under /tmp. No shared compiler server: every build of this user would use it, so it is not ours to stop.
      const outside = join(root, "outside");
      execFileSync("cp", ["-R", source, outside]);
      execFileSync(
        "dotnet",
        [
          "build",
          "s.slnx",
          "-m:2",
          "-nodeReuse:true",
          "-p:UseSharedCompilation=false",
        ],
        {
          cwd: outside,
          stdio: "ignore",
          env: {
            ...process.env,
            MSBUILDDISABLENODEREUSE: "",
            MSBUILDNODEHANDSHAKESALT: salt,
          },
        },
      );
      // Taken before any sandboxed build, so none of these is one a sandboxed build started.
      const outsidePids = processesWithSalt(salt);
      sockets = msbuildSockets(outsidePids);
      assert.ok(
        sockets.length > 0,
        "the outside build must leave a node or server to find",
      );
      runner = new SandcastlePhaseRunner({
        task: { id: "dotnet-outside", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/dotnet-outside",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      await runner.run("checks", { currentHead: head });
      const realDotnet = execFileSync("sh", ["-c", "command -v dotnet"], {
        encoding: "utf8",
      }).trim();
      const build = async (name, seconds, command) => {
        const log = join(root, "runtime", name);
        const result = await runner.sandbox.exec(
          limited(
            seconds,
            `mkdir -p '${log}' && MSBUILDNODEHANDSHAKESALT='${salt}' MSBUILDDEBUGCOMM=1 MSBUILDDEBUGPATH='${log}' ${command}`,
          ),
        );
        const trace = await runner.sandbox.exec(
          `cat '${log}'/* 2>/dev/null; true`,
        );
        return { ...result, trace: trace.stdout };
      };
      // A single-node build talks to no node or server, so its trace is empty; the build without the shim below proves
      // that an outside one was there to find and that the trace would have named it.
      const shimmed = await build("shimmed", 120, "dotnet build s.slnx");
      assert.equal(shimmed.exitCode, 0, `${shimmed.stdout}${shimmed.stderr}`);
      // A shimmed build has no reason to name any MSBuild socket, this test's or another build's.
      assert.doesNotMatch(shimmed.trace, /\/tmp\/MSBuild(?:Server-|\d)/u);
      // Held by a process started outside as the control begins, so what answers it is not one a sandboxed build
      // started. Afterwards is too late to look: a node exits when the control is killed.
      const listening = msbuildSockets(outsidePids);
      const without = await build(
        "without",
        20,
        `MSBUILDDISABLENODEREUSE= '${realDotnet}' build s.slnx --no-incremental -nodeReuse:true`,
      );
      assert.ok(
        sockets.some(
          (socket) =>
            listening.includes(socket) &&
            without.trace.includes(
              `Successfully connected to pipe ${socket}...!`,
            ),
        ),
        `without the shim the build must reach an outside node or server: ${without.trace}`,
      );
    } finally {
      try {
        // Never another build's processes: this runs on the operator's Mac.
        const pids = processesWithSalt(salt);
        // A server that has already exited can leave its socket; its name carries the salt, so no other build's can.
        const left = new Set([
          ...sockets.filter((name) => name.startsWith("/tmp/MSBuildServer-")),
          ...msbuildSockets(pids),
        ]);
        for (const pid of pids) {
          try {
            process.kill(pid);
          } catch {
            // The process has already exited.
          }
        }
        for (const socket of left) rmSync(socket, { force: true });
      } finally {
        if (runner) await runner.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
