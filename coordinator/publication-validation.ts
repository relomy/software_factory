import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { diffBaseEnv } from "./diff-base.ts";
import { installDotnetShim } from "./dotnet-shim.ts";
import {
  createHostGitExecutor,
  resolveCommandLineToolsGit,
} from "./host-git-tool.ts";
import { resolveHooksDirectory } from "./hook-gate.ts";
import { dotnetEnvironment } from "./native-sandbox-options.ts";
import type { privateGitSetup } from "./private-git-setup.ts";
import {
  createOutputTail,
  writeHookOutputTail,
  writePrivateOutputTail,
} from "./push-output.ts";
import { copyNativeHooks, provisionSandboxHooks } from "./sandbox-hooks.ts";
import { runSetupCommand, setupFailureOf } from "./sandbox-setup.ts";
import { isMissing } from "./missing-file.ts";
import { sandboxToolPathSwap } from "./sandbox-tool-path.ts";
import { gitShow, pathWithUv, selectUvAtCommit } from "./uv-tools.ts";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const mount = (path: string, readonly = false) => ({
  hostPath: path,
  sandboxPath: path,
  readonly,
});
const timeout = 10 * 60 * 1000;

export async function validatePublication({
  sourcePath,
  home,
  commit,
  old,
  ref,
  destination,
  setupCommands,
  diffBase,
  startingCommit,
  selectUv = selectUvAtCommit,
  diagnosticsDirectory,
  secrets,
  createSetupPreparer,
  rejectHook,
  git,
}: {
  sourcePath: string;
  home: string;
  commit: string;
  old: string | null;
  ref: string;
  destination: string;
  setupCommands: string[];
  diffBase?: string;
  /** The run's starting commit, whose uv pin selects the uv the setup commands and the hook run with. */
  startingCommit?: string;
  selectUv?: typeof selectUvAtCommit;
  diagnosticsDirectory?: string;
  secrets: () => readonly string[];
  createSetupPreparer: typeof privateGitSetup;
  rejectHook?: (message: string) => Error;
  git: (cwd: string, ...args: string[]) => string;
}) {
  // Loaded here, before any side effect, so 167 test files that only import this module do not pay for Sandcastle.
  // A failed import rejects this call before the scratch root exists, where a static import failed at module load.
  const { createWorktree } = await import("@ai-hero/sandcastle");
  const { seatbelt } = await import("@ai-hero/sandcastle/sandboxes/seatbelt");
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-validation-")),
  );
  try {
    const gitTool = resolveCommandLineToolsGit();
    const uv = startingCommit
      ? await selectUv({
          show: gitShow((args) => git(home, ...args), startingCommit),
        })
      : undefined;
    const validation = join(root, "repository");
    const cache = join(root, "uv-cache");
    await mkdir(cache);
    // This sandbox has no /tmp either: a multi-project dotnet command needs the shim, as in every task sandbox.
    const dotnetShim = installDotnetShim(cache);
    const toolchain = `export PATH=${quote(dotnetShim)}:${quote(dirname(gitTool))}:"$PATH"`;
    const sandboxToolPath = pathWithUv(uv, `${dotnetShim}:${dirname(gitTool)}`);
    // pnpm 12 keeps lock files under XDG_RUNTIME_DIR when it is owner-only, else in /tmp, which stays denied.
    // The explicit chmod keeps the directory 0700 whatever the umask.
    const xdgRuntime = join(root, "xdg-runtime");
    await mkdir(xdgRuntime, { mode: 0o700 });
    await chmod(xdgRuntime, 0o700);
    git(root, "init", "--quiet", "--template=", validation);
    git(validation, "config", "--local", "core.hooksPath", "/dev/null");
    git(validation, "fetch", "--quiet", "--no-tags", "--", home, commit);
    // Sandcastle resolves its environment from the parent repository.
    // Keep candidate files confined to the linked worktree.
    const worktree = await createWorktree({
      cwd: validation,
      branchStrategy: {
        type: "branch",
        branch: "validation",
        baseBranch: commit,
      },
    });
    try {
      const checkout = await realpath(worktree.worktreePath);
      const configured = resolveHooksDirectory(home, git);
      const original = join(configured.directory, "pre-push");
      const required = await executable(original);
      const hooks = await provisionSandboxHooks({
        sourcePath: home,
        worktreePath: checkout,
        git,
      });
      if (hooks.outcome === "unavailable" && "reason" in hooks)
        throw new Error(`Publication hooks are unavailable: ${hooks.reason}`);
      let hook;
      if ("location" in hooks && hooks.location === "git-directory") {
        if (required) {
          hook = join(validation, ".git", "hooks", "pre-push");
          await copyNativeHooks(configured.directory, dirname(hook));
        }
      } else if ("directory" in hooks && typeof hooks.directory === "string") {
        hook = resolve(checkout, hooks.directory, "pre-push");
      }
      const hadExecutable = hook !== undefined && (await executable(hook));
      if (required && !hadExecutable)
        throw new Error("Publication required pre-push hook is unavailable");
      if (
        git(checkout, "rev-parse", "HEAD") !== commit ||
        git(checkout, "status", "--porcelain", "--untracked-files=all")
      )
        throw new Error(
          `Publication validation requires a clean checkout of ${commit}`,
        );
      const input = setupCommands.length
        ? await createSetupPreparer({
            sourcePath,
            directory: join(root, "inputs"),
            executeGit: createHostGitExecutor(gitTool),
            secrets,
          })({
            cwd: checkout,
            revision: commit,
            sandboxRoots: [root, checkout],
          })
        : undefined;
      const metadata = join(validation, "pyproject.toml");
      const checkoutMetadata = join(checkout, "pyproject.toml");
      const hasMetadata = await lstat(checkoutMetadata).then(
        (entry) => entry.isFile(),
        (error: NodeJS.ErrnoException) => {
          if (isMissing(error)) return false;
          throw error;
        },
      );
      if (hasMetadata) await copyFile(checkoutMetadata, metadata);
      // Seatbelt builds the sandbox's `PATH` from this process's `PATH` as the sandbox is created: the selected uv, the
      // dotnet shim and the Git tool go first there, not only in the setup script.
      const sandbox = await sandboxToolPathSwap(() => sandboxToolPath)(() =>
        worktree.createSandbox({
          sandbox: seatbelt({
            env: {
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_TERMINAL_PROMPT: "0",
              UV_CACHE_DIR: cache,
              XDG_RUNTIME_DIR: xdgRuntime,
              ...dotnetEnvironment(cache),
              // Setup and the pre-push hook see the run's diff base as its sandboxes did; unset when unknown.
              ...diffBaseEnv(diffBase),
            },
            mounts: [
              mount(cache),
              mount(xdgRuntime),
              ...(hasMetadata ? [mount(metadata, true)] : []),
              ...(input ? [mount(input.directory, true)] : []),
            ],
          }),
        }),
      );
      try {
        for (const [index, command] of setupCommands.entries()) {
          let setupOutput = "";
          // oxlint-disable-next-line eslint/no-await-in-loop -- Setup commands depend on earlier commands.
          await runSetupCommand(
            {
              exec: (
                script: string,
                options: Parameters<typeof sandbox.exec>[1],
              ) =>
                sandbox.exec(
                  `${toolchain}\nexport npm_config_ignore_scripts=true\nexport pnpm_config_ignore_scripts=true\n${script}`,
                  options,
                ),
            },
            command,
            {
              scope: "publication validation",
              attempt: 1,
              commandIndex: index + 1,
              workingDirectory: checkout,
              gitConfig: input?.gitConfig,
              preparedGitOrigins: input?.gitOrigins,
              setupTimeoutMs: timeout,
              signal: undefined,
              recordSetup(record: {
                event: string;
                failureReason?: string;
                stdout?: string;
                stderr?: string;
              }) {
                if (record.event !== "finished" || !record.failureReason)
                  return;
                const output = createOutputTail();
                output.retain(Buffer.from(record.stdout ?? ""));
                output.retain(Buffer.from("\n"));
                output.retain(Buffer.from(record.stderr ?? ""));
                setupOutput = output.redacted(secrets()).trim();
              },
            },
          ).catch(async (error: unknown) => {
            const failure = setupFailureOf(error);
            if (error instanceof Error && failure) {
              const { hint, output } = failure;
              const path = await writePrivateOutputTail(
                diagnosticsDirectory,
                "publication-setup-output-tail.log",
                hint ? setupOutput : "",
              );
              const detail =
                hint ?? (output ? setupOutput.slice(-output.length) : "");
              throw new Error(
                `${error.message}${detail ? `\n${detail}` : ""}${path ? `\nSetup output at ${path}` : ""}`,
              );
            }
            throw error;
          });
        }
        const available = hook !== undefined && (await executable(hook));
        if (hadExecutable && !available)
          throw new Error(
            "Publication required pre-push hook is unavailable after setup",
          );
        if (hook && available) {
          const stdin =
            old === commit
              ? ""
              : `${commit} ${commit} ${ref} ${old ?? "0".repeat(commit.length)}\n`;
          const result = await sandbox.exec(
            `${toolchain}\nexec ${quote(hook)} ${quote(destination)} ${quote(destination)}`,
            { stdin },
          );
          const prePushHook = { checkout, exitCode: result.exitCode };
          if (result.exitCode !== 0) {
            const output = createOutputTail();
            output.retain(Buffer.from(result.stdout ?? ""));
            output.retain(Buffer.from(result.stderr ?? ""));
            const path = await writeHookOutputTail(
              diagnosticsDirectory,
              output.redacted(secrets()),
            );
            if (rejectHook)
              throw rejectHook(
                `hook failure; publication validation; exit=${result.exitCode}${path ? `; hook-output=${path}` : ""}`,
              );
            throw Object.assign(
              new Error(
                `Publication pre-push hook exited with code ${result.exitCode}${path ? `. Hook output at ${path}` : ""}`,
              ),
              { prePushHook },
            );
          }
          return prePushHook;
        }
      } finally {
        await sandbox.close();
      }
    } finally {
      await worktree.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function executable(path: string) {
  return await stat(path).then(
    (entry) =>
      entry.isFile() &&
      access(path, constants.X_OK).then(
        () => true,
        () => false,
      ),
    () => false,
  );
}
