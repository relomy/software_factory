// Builds Sandcastle's native sandbox options (env and mounts) for one sandbox, and the host lookups that feed them.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { diffBaseEnv } from "./diff-base.ts";
import type { IssueImages } from "./issue-images.ts";
import { containsPath } from "./run-repository.ts";

// A host path made visible inside the sandbox at `sandboxPath`; read-only when `readonly` is set.
export interface SandboxMount {
  hostPath: string;
  sandboxPath: string;
  readonly?: boolean;
}

// What one sandbox's options are built from: the run's directories, the source checkout's guarded mounts and env.
interface NativeSandboxFacts {
  codexHome?: string;
  cacheDirectory: string;
  runtimeDirectory: string;
  hostTemp?: boolean;
  workspaceMetadataPaths?: string[];
  xcrunCachePath?: string;
  sourceGitMounts?: SandboxMount[];
  sourceGitEnv?: Record<string, string>;
  originalSourcePath?: string;
  originalSourceCommonDirectory?: string;
  diffBase?: string;
  /** The run's downloaded issue images; mounted read-only, never writable (`issue-images.ts`). */
  inputsDirectory?: string;
}

/**
 * The inputs folder a sandbox of `scope` is given: the run's, for a run whose issue had an image file, in every sandbox
 * but the checks sandbox, which runs the repository's own commands and never reads the images.
 */
export function inputsDirectoryForScope(
  scope: string,
  images: IssueImages | undefined,
) {
  return scope !== "checks" && images?.images.length
    ? images.directory
    : undefined;
}

// The per-user Darwin temp directory, where xcrun keeps its cache; "/nonexistent" off macOS so nothing is found.
export function hostDarwinTempDirectory() {
  try {
    return execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "/nonexistent";
  }
}

export async function existingFiles(directory: string, names: string[]) {
  const found: string[] = [];
  for (const name of names) {
    const path = join(directory, name);
    if (
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await stat(path).then(
        (entry) => entry.isFile(),
        () => false,
      )
    )
      found.push(path);
  }
  return found;
}

// pnpm 12 takes its store lock files under XDG_RUNTIME_DIR when it is an owner-only directory, else under /tmp,
// which ADR 0004 denies to every sandbox but checks. A private directory inside the already-writable runtime mount
// keeps /tmp denied and adds no mount.
export function xdgRuntimeDirectory(runtimeDirectory: string) {
  return join(runtimeDirectory, "xdg-runtime");
}

// dotnet and NuGet default to writable paths under the home directory, which every sandbox denies. These task-owned
// paths sit inside the already-writable cache directory (the task uv cache's lifetime), so no mount is added.
export function dotnetEnvironment(cacheDirectory: string) {
  const root = join(cacheDirectory, "dotnet");
  return {
    DOTNET_CLI_HOME: join(root, "cli-home"),
    NUGET_PACKAGES: join(root, "nuget-packages"),
    NUGET_HTTP_CACHE_PATH: join(root, "nuget-http-cache"),
    NUGET_PLUGINS_CACHE_PATH: join(root, "nuget-plugins-cache"),
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    DOTNET_NOLOGO: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    // .NET's FileSystemWatcher uses FSEvents on macOS; Seatbelt denies that mach-lookup without a denial log, and the
    // watcher spins (a WebApplicationFactory host never boots). Polling avoids FSEvents without widening the profile.
    DOTNET_USE_POLLING_FILE_WATCHER: "true",
    // No MSBuild node outlives its build for another to find. This alone does not cure the /tmp hang: the `dotnet` shim
    // (`dotnet-shim.ts`) adds the single-node flags (not the node flags for a file-based app), and the variable also reaches setup commands and scripts.
    MSBUILDDISABLENODEREUSE: "1",
    // MSBuild reads this as the property: no compile goes to a compiler server started outside. The shim passes it as an
    // argument too, but a `dotnet` that a test starts bypasses the shim. A project that sets the property itself wins.
    UseSharedCompilation: "false",
  };
}

export function nativeSandboxOptions({
  codexHome,
  cacheDirectory,
  runtimeDirectory,
  hostTemp = false,
  workspaceMetadataPaths = [],
  xcrunCachePath,
  sourceGitMounts = [],
  sourceGitEnv = {},
  originalSourcePath,
  originalSourceCommonDirectory,
  diffBase = "",
  inputsDirectory,
}: NativeSandboxFacts) {
  const options: {
    env: Record<string, string>;
    mounts: SandboxMount[];
  } = {
    env: {
      ...sourceGitEnv,
      // The run's diff base, one constant per run, so every scope gets the same value; unset when the run has none.
      // See docs/coordinator/target-repos.md.
      ...diffBaseEnv(diffBase),
      ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      UV_CACHE_DIR: cacheDirectory,
      ...dotnetEnvironment(cacheDirectory),
      XDG_RUNTIME_DIR: xdgRuntimeDirectory(runtimeDirectory),
    },
    mounts: [
      ...(codexHome ? [{ hostPath: codexHome, sandboxPath: codexHome }] : []),
      { hostPath: cacheDirectory, sandboxPath: cacheDirectory },
      {
        hostPath: runtimeDirectory,
        sandboxPath: runtimeDirectory,
      },
      // A child that scrubs its environment (and runs with cwd "/") falls back to Python's default
      // temp search, which probes /tmp itself; a task-scoped subpath does not satisfy it (observed).
      // Checks sandbox only (`hostTemp`): the model never gets host /tmp. See docs/adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md.
      ...(hostTemp ? [{ hostPath: "/tmp", sandboxPath: "/tmp" }] : []),
      // A child with a scrubbed PATH runs the /usr/bin/git xcrun shim, which prints cache-write errors
      // under Seatbelt unless the host's already-populated cache file is readable. Read-only, never written.
      // Kept on both sandboxes: one file, no secrets, and model-phase git with a scrubbed PATH needs it too.
      // Observed: uv's ancestor workspace discovery reads the checkout root's pyproject.toml from the nested worktree.
      // The source checkout's HEAD, packed-refs and description: the task never writes them, and a write there
      // can redirect or break the operator's checkout. Both sandboxes, since checks run model-authored code.
      ...sourceGitMounts,
      // Images of the issue, outside the worktree and the writable runtime directory, so the agent can read them
      // and nothing it does can change them or publish them as evidence.
      ...(inputsDirectory
        ? [
            {
              hostPath: inputsDirectory,
              sandboxPath: inputsDirectory,
              readonly: true,
            },
          ]
        : []),
      ...[
        ...workspaceMetadataPaths,
        ...(xcrunCachePath ? [xcrunCachePath] : []),
      ].map((path) => ({
        hostPath: path,
        sandboxPath: path,
        readonly: true,
      })),
    ],
  };
  if (originalSourcePath) {
    for (const mount of options.mounts) {
      const path = existsSync(mount.hostPath)
        ? realpathSync(mount.hostPath)
        : resolve(mount.hostPath);
      if (
        !mount.readonly &&
        [originalSourcePath, originalSourceCommonDirectory]
          .filter(Boolean)
          .some((source) => containsPath(path, source!))
      )
        throw new Error(
          `Sandbox write grant includes original source: ${path}`,
        );
    }
  }
  return options;
}
