// Shared by the real Sandcastle and Seatbelt runner tests: why they skip, and the MSBuild fixtures of the dotnet ones.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// GitHub macOS runners ship Git via Xcode, not Command Line Tools, so the runner's default resolver throws there.
function commandLineToolsGitAvailable() {
  try {
    resolveCommandLineToolsGit();
    return true;
  } catch {
    return false;
  }
}

export function skipReason() {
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

export function dotnetAvailable() {
  try {
    execFileSync("dotnet", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// A Codex home the runner accepts, holding no credentials.
export async function writeCodexHome(codexHome: string) {
  await mkdir(codexHome, { mode: 0o700 });
  await chmod(codexHome, 0o700);
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
}

// Three package-free projects, two of which reference the first: a restore or build of them starts MSBuild worker
// nodes, which a single project never does.
export async function multiProjectFixture(root: string) {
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
  await writeCodexHome(codexHome);
  return { source, codexHome, head };
}

const shellQuote = (text: string) =>
  `'${text.replaceAll("'", String.raw`'\''`)}'`;

// Runs `command` under a wall-clock limit, in its own process group so a hung MSBuild is killed with its children.
export const limited = (seconds: number, command: string) => {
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
export const processesWithSalt = (salt: string) =>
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
export const msbuildSockets = (pids: number[]) => {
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

type Sandbox = NonNullable<SandcastlePhaseRunner["sandbox"]>;

// A runner on the repository `<root>/app`, with the Codex home, cache and runtime directories beside it.
export const openRunner = (
  root: string,
  task: string,
  head: string,
  checks = ["true"],
) =>
  new SandcastlePhaseRunner({
    task: { id: task, request: "x", input: { head } },
    repositoryPath: join(root, "app"),
    branch: `factory/${task}`,
    model: "none",
    codexHome: join(root, "codex-home"),
    checks,
    diagnosticsDirectory: join(root, "diagnostics"),
    cacheDirectory: join(root, "cache"),
    runtimeDirectory: join(root, "runtime"),
  });

export const assertNoTmp = async (sandbox: Sandbox) => {
  const listing = await sandbox.exec("ls /tmp");
  assert.notEqual(listing.exitCode, 0, "the model sandbox must have no /tmp");
};

// Outside the sandbox, a parallel build with node reuse leaves worker nodes, and from .NET 11 a build server,
// listening under /tmp. No shared compiler server: every build of this user would use it, so it is not ours to stop.
// Returns what is listening, taken before any sandboxed build, so none of it is one a sandboxed build started.
// An MSBuild worker node stays for this build's reuse only at normal priority (OutOfProcNode.HandleNodeBuildComplete),
// and a hosted macOS runner runs its jobs above it, so the build is lowered back to it (lowering needs no privilege).
// A run already at or below normal is left as it is.
export const startOutsideBuild = (
  root: string,
  source: string,
  salt: string,
) => {
  const outside = join(root, "outside");
  execFileSync("cp", ["-R", source, outside]);
  execFileSync(
    "nice",
    [
      "-n",
      String(Math.max(0, -getPriority())),
      "dotnet",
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
  const pids = processesWithSalt(salt);
  return { pids, sockets: msbuildSockets(pids) };
};

// Never another build's processes: this runs on the operator's Mac.
export const stopSaltedBuilds = (salt: string, sockets: string[]) => {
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
};

interface TracedRun {
  root: string;
  salt: string;
}

// Runs `command` in the sandbox with the salt and an MSBuild comm trace, and returns the trace beside the result.
export const tracedBuild = async (
  sandbox: Sandbox,
  { root, salt }: TracedRun,
  name: string,
  seconds: number,
  command: string,
) => {
  const log = join(root, "runtime", name);
  const result = await sandbox.exec(
    limited(
      seconds,
      `mkdir -p '${log}' && export MSBUILDNODEHANDSHAKESALT='${salt}' MSBUILDDEBUGCOMM=1 MSBUILDDEBUGPATH='${log}' && ${command}`,
    ),
  );
  const trace = await sandbox.exec(`cat '${log}'/* 2>/dev/null; true`);
  return { ...result, trace: trace.stdout };
};

// The control that makes an empty trace mean something: a build without the shim reaches an outside node or server,
// and the trace names it.
export const assertControlReachesOutside = async (
  sandbox: Sandbox,
  run: TracedRun,
  outside: ReturnType<typeof startOutsideBuild>,
) => {
  // Held by a process started outside as the control begins, so what answers it is not one a sandboxed build
  // started. Afterwards is too late to look: a node exits when the control is killed.
  const listening = msbuildSockets(outside.pids);
  const realDotnet = execFileSync("sh", ["-c", "command -v dotnet"], {
    encoding: "utf8",
  }).trim();
  const without = await tracedBuild(
    sandbox,
    run,
    "without",
    20,
    `MSBUILDDISABLENODEREUSE= '${realDotnet}' build s.slnx --no-incremental -nodeReuse:true`,
  );
  assert.ok(
    outside.sockets.some(
      (socket) =>
        listening.includes(socket) &&
        without.trace.includes(`Successfully connected to pipe ${socket}...!`),
    ),
    `without the shim the build must reach an outside node or server: ${without.trace}`,
  );
};

// A shimmed build has no reason to name any MSBuild socket, this test's or another build's.
export const assertNoMsbuildSocket = (
  result: Awaited<ReturnType<typeof tracedBuild>>,
) => {
  assert.equal(result.exitCode, 0, `${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.trace, /\/tmp\/MSBuild(?:Server-|\d)/u);
};

// The newest installed SDK of a major, which a global.json then pins.
const newestSdk = (major: string) => {
  if (!dotnetAvailable()) return undefined;
  return (
    execFileSync("dotnet", ["--list-sdks"], {
      cwd: tmpdir(),
      encoding: "utf8",
    })
      .split("\n")
      .map((line) => line.replace(/ .*/u, ""))
      // The list is in ascending order.
      .findLast((version) => version.startsWith(`${major}.`))
  );
};

export const pinSdk = (source: string, sdk: string) =>
  writeFile(
    join(source, "global.json"),
    `{"sdk":{"version":"${sdk}","rollForward":"disable"}}\n`,
  );

// File-based apps came with .NET 10. Each of these majors gets its own run, and one that is not installed says so.
export const scriptSdks = ["10", "11"].map((major) => ({
  major,
  sdk: newestSdk(major),
}));
