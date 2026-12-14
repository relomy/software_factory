// What the runner checks on the host before it opens a sandbox: reopen the run repository, check the source checkout
// and the `--codex-home` ownership and modes, refuse ambient credentials and API keys, and create the private
// directories the run writes to. Private to `coordinator/sandcastle-runner.ts`.
import { chmod, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { hostGitPassthroughStderr } from "../host-git.ts";
import { xdgRuntimeDirectory } from "../native-sandbox-options.ts";
import { ensurePrivateDirectory } from "../private-files.ts";
import {
  DISALLOWED_PROVIDER_ENV,
  assertNoApiKeysInSandcastleEnv,
  realpathOrOriginal,
} from "../provider-credentials.ts";
import { reopenRunRepository } from "../run-repository.ts";

// What `checkHostInputs` reads: the settings, with the workspace's run repository, source path and codex home.
interface HostInputs {
  runRepository: { repositoryPath: string; sourcePath?: string } | undefined;
  sourceRepositoryPath: string;
  codexHome: string | undefined;
  modelSelection: { provider: string } | null;
  diagnosticsDirectory: string;
  cacheDirectory: string;
  runtimeDirectory: string;
  claudeSessionStorage: { hostProjectsDir: string };
}

// Block A of `open`. Returns the codex home as its real path, which the sandboxes mount and the boundary records.
export async function checkHostInputs(inputs: HostInputs) {
  let { codexHome } = inputs;
  if (inputs.runRepository)
    reopenRunRepository(inputs.runRepository, {
      full: false,
      git: hostGitPassthroughStderr,
    });
  if (!(await stat(inputs.sourceRepositoryPath)).isDirectory())
    throw new Error("--repo must point to a directory");
  if (codexHome) {
    const codeHomeStat = await stat(codexHome);
    if (!codeHomeStat.isDirectory())
      throw new Error("--codex-home must point to a directory");
    codexHome = await realpath(codexHome);
    const personalCodexHome = await realpathOrOriginal(
      resolve(homedir(), ".codex"),
    );
    const pathFromPersonalHome = relative(personalCodexHome, codexHome);
    if (
      pathFromPersonalHome === "" ||
      (!pathFromPersonalHome.startsWith("..") &&
        !isAbsolute(pathFromPersonalHome))
    ) {
      throw new Error(
        "Refusing to mount the personal ~/.codex directory; use task-owned Codex auth state",
      );
    }
    const authFile = await lstat(join(codexHome, "auth.json"));
    if (
      !authFile.isFile() ||
      authFile.isSymbolicLink() ||
      (process.getuid && authFile.uid !== process.getuid())
    ) {
      throw new Error(
        "--codex-home must contain the task-owned auth.json file",
      );
    }
    if ((codeHomeStat.mode & 0o077) !== 0 || (authFile.mode & 0o077) !== 0) {
      throw new Error("--codex-home and auth.json must be owner-only");
    }
  }
  const ambient = DISALLOWED_PROVIDER_ENV.filter((key) => process.env[key]);
  if (inputs.modelSelection?.provider === "claude" && ambient.length)
    throw new Error(
      `Remove ambient provider credentials/overrides before running: ${ambient.join(", ")}`,
    );
  await assertNoApiKeysInSandcastleEnv(inputs.sourceRepositoryPath);
  if (
    inputs.modelSelection?.provider === "claude" &&
    inputs.runRepository?.sourcePath
  )
    await assertNoApiKeysInSandcastleEnv(inputs.runRepository.sourcePath);
  await mkdir(inputs.diagnosticsDirectory, { recursive: true, mode: 0o700 });
  await chmod(inputs.diagnosticsDirectory, 0o700);
  await mkdir(inputs.cacheDirectory, { recursive: true, mode: 0o700 });
  await chmod(inputs.cacheDirectory, 0o700);
  await mkdir(inputs.runtimeDirectory, { recursive: true, mode: 0o700 });
  await chmod(inputs.runtimeDirectory, 0o700);
  // pnpm rejects a looser directory (and falls back to /tmp), so chmod past the umask on every open, reopens included.
  const xdgRuntime = xdgRuntimeDirectory(inputs.runtimeDirectory);
  await mkdir(xdgRuntime, { recursive: true, mode: 0o700 });
  await chmod(xdgRuntime, 0o700);
  if (inputs.modelSelection?.provider === "claude")
    ensurePrivateDirectory(inputs.claudeSessionStorage.hostProjectsDir);
  return codexHome;
}
