// Builds Sandcastle's native sandbox options (env and mounts) for one sandbox, and the host lookups that feed them.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { containsPath } from "./run-repository.ts";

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

export async function existingFiles(directory, names) {
  const found = [];
  for (const name of names) {
    const path = join(directory, name);
    if (
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await stat(path).then(
        (entry) => entry.isFile(),
        () => false
      )
    )
      found.push(path);
  }
  return found;
}

// pnpm 12 takes its store lock files under XDG_RUNTIME_DIR when it is an owner-only directory, else under /tmp,
// which ADR 0004 denies to every sandbox but checks. A private directory inside the already-writable runtime mount
// keeps /tmp denied and adds no mount.
export function xdgRuntimeDirectory(runtimeDirectory) {
  return join(runtimeDirectory, "xdg-runtime");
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
}) {
  const options = {
    env: {
      ...sourceGitEnv,
      // The run's diff base (coordinator/diff-base.ts), one constant per run, so every scope gets the same value; unset
      // when the run has none. See docs/coordinator/target-repos.md.
      ...(diffBase ? { FACTORY_DIFF_BASE: diffBase } : {}),
      ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      UV_CACHE_DIR: cacheDirectory,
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
          .some((source) => containsPath(path, source))
      )
        throw new Error(
          `Sandbox write grant includes original source: ${path}`
        );
    }
  }
  return options;
}
