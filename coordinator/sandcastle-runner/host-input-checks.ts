// What the runner checks on the host before it opens a sandbox: reopen the run repository, check the source checkout
// and the `--codex-home` ownership and modes, refuse ambient credentials and API keys, and create the private
// directories the run writes to. Private to `coordinator/sandcastle-runner.mjs`.
import { chmod, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { hostGitPassthroughStderr } from "../host-git.mjs";
import { ensurePrivateDirectory } from "../private-files.mjs";
import {
  DISALLOWED_PROVIDER_ENV,
  assertNoApiKeysInSandcastleEnv,
  realpathOrOriginal,
} from "../provider-credentials.mjs";
import { reopenRunRepository } from "../run-repository.mjs";

// The runner members `checkHostInputs` reads (`codexHome` also writes); the runner class satisfies this structurally.
interface HostInputRunner {
  runRepository: { repositoryPath: string; sourcePath?: string } | undefined;
  sourceRepositoryPath: string;
  codexHome: string | undefined;
  modelSelection: { provider: string } | null;
  diagnosticsDirectory: string;
  cacheDirectory: string;
  runtimeDirectory: string;
  claudeSessionStorage: { hostProjectsDir: string };
}

// Block A of `open`. The runner is read where each member is used, because `codexHome` is replaced by its real path.
export async function checkHostInputs(runner: HostInputRunner) {
  if (runner.runRepository)
    reopenRunRepository(runner.runRepository, {
      full: false,
      git: hostGitPassthroughStderr,
    } as Parameters<typeof reopenRunRepository>[1]);
  if (!(await stat(runner.sourceRepositoryPath)).isDirectory())
    throw new Error("--repo must point to a directory");
  if (runner.codexHome) {
    const codeHomeStat = await stat(runner.codexHome);
    if (!codeHomeStat.isDirectory())
      throw new Error("--codex-home must point to a directory");
    runner.codexHome = await realpath(runner.codexHome);
    const personalCodexHome = await realpathOrOriginal(
      resolve(homedir(), ".codex")
    );
    const pathFromPersonalHome = relative(personalCodexHome, runner.codexHome);
    if (
      pathFromPersonalHome === "" ||
      (!pathFromPersonalHome.startsWith("..") &&
        !isAbsolute(pathFromPersonalHome))
    ) {
      throw new Error(
        "Refusing to mount the personal ~/.codex directory; use task-owned Codex auth state"
      );
    }
    const authFile = await lstat(join(runner.codexHome, "auth.json"));
    if (
      !authFile.isFile() ||
      authFile.isSymbolicLink() ||
      (process.getuid && authFile.uid !== process.getuid())
    ) {
      throw new Error(
        "--codex-home must contain the task-owned auth.json file"
      );
    }
    if ((codeHomeStat.mode & 0o077) !== 0 || (authFile.mode & 0o077) !== 0) {
      throw new Error("--codex-home and auth.json must be owner-only");
    }
  }
  const ambient = DISALLOWED_PROVIDER_ENV.filter((key) => process.env[key]);
  if (runner.modelSelection?.provider === "claude" && ambient.length)
    throw new Error(
      `Remove ambient provider credentials/overrides before running: ${ambient.join(", ")}`
    );
  await assertNoApiKeysInSandcastleEnv(runner.sourceRepositoryPath);
  if (
    runner.modelSelection?.provider === "claude" &&
    runner.runRepository?.sourcePath
  )
    await assertNoApiKeysInSandcastleEnv(runner.runRepository.sourcePath);
  await mkdir(runner.diagnosticsDirectory, { recursive: true, mode: 0o700 });
  await chmod(runner.diagnosticsDirectory, 0o700);
  await mkdir(runner.cacheDirectory, { recursive: true, mode: 0o700 });
  await chmod(runner.cacheDirectory, 0o700);
  await mkdir(runner.runtimeDirectory, { recursive: true, mode: 0o700 });
  await chmod(runner.runtimeDirectory, 0o700);
  if (runner.modelSelection?.provider === "claude")
    ensurePrivateDirectory(runner.claudeSessionStorage.hostProjectsDir);
}
