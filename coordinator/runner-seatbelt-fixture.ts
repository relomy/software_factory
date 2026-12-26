// Shared by the real Sandcastle and Seatbelt runner tests: why they skip, and the MSBuild fixtures of the dotnet ones.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
