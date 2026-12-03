// Shared fixtures for the real-Seatbelt Mach and browser tests. Not a test file.
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { sandboxExecAvailable } from "./test-capabilities.ts";
import { gitChildEnv } from "./git-env.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

/** `false` when the real-Seatbelt tests of the patched Sandcastle option can run, else why not. */
export function patchedSeatbeltSkipReason(): string | false {
  if (process.platform !== "darwin" || !sandboxExecAvailable())
    return "Seatbelt unavailable";
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
  } catch {
    return "python3 unavailable";
  }
  return unpatchedSkipReason();
}

export const installedSeatbelt = new URL(
  "./node_modules/@ai-hero/sandcastle/dist/sandboxes/seatbelt.js",
  import.meta.url
);

/** `false` when the installed Sandcastle carries the coordinator's patch. */
export function unpatchedSkipReason(): string | false {
  return readFileSync(installedSeatbelt, "utf8").includes("machServicePrefixes")
    ? false
    : "Sandcastle is unpatched here; run `npm run setup`";
}

// One bootstrap call per `lookup:<name>` or `check_in:<name>` argument, printing the kernel's return code.
export const MACH_PROBE = `import ctypes, json, sys
libc = ctypes.CDLL(None)
port = ctypes.c_uint.in_dll(libc, "bootstrap_port")
results = {}
for probe in sys.argv[1:]:
    operation, name = probe.split(":", 1)
    call = libc.bootstrap_look_up if operation == "lookup" else libc.bootstrap_check_in
    results[probe] = call(port, name.encode(), ctypes.byref(ctypes.c_uint(0)))
print(json.dumps(results))
`;

export type MachResults = Record<string, number>;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const machCommand = (probes: string[]) =>
  `python3 -c ${quote(MACH_PROBE)} ${probes.map(quote).join(" ")}`;

export const parseMachResults = (stdout: string) =>
  JSON.parse(stdout.trim()) as MachResults;

export function machResults(probes: string[]): MachResults {
  return parseMachResults(
    execFileSync("python3", ["-c", MACH_PROBE, ...probes], {
      encoding: "utf8",
    })
  );
}

export async function withSeatbeltSandbox(
  options: Parameters<typeof seatbelt>[0],
  use: (sandbox: {
    exec: (
      command: string
    ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
    mach: (probes: string[]) => Promise<MachResults>;
  }) => Promise<void>
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-mach-rules-"))
  );
  const repository = createScratchRepo(join(root, "repo"));
  await writeFile(join(repository, "seed"), "seed\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repository, ...args], {
      stdio: "ignore",
      env: gitChildEnv(),
    });
  git("add", "seed");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "seed"
  );
  const worktree = await createWorktree({
    cwd: repository,
    branchStrategy: {
      type: "branch",
      branch: "mach-rules",
      baseBranch: "main",
    },
  });
  try {
    const sandbox = await worktree.createSandbox({
      sandbox: seatbelt(options),
    });
    try {
      await use({
        exec: (command) => sandbox.exec(command),
        async mach(probes) {
          const result = await sandbox.exec(machCommand(probes));
          if (result.exitCode !== 0) throw new Error(result.stderr);
          return parseMachResults(result.stdout);
        },
      });
    } finally {
      await sandbox.close();
    }
  } finally {
    await worktree.close();
    await rm(root, { recursive: true, force: true });
  }
}
