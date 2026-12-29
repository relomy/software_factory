// The target's tracked `commit-msg` hook, run inside Seatbelt in a checkout of the run's starting commit.
//
// The hook script is `.husky/commit-msg` or `.githooks/commit-msg` as of the starting commit, whether or not the
// source checkout configured hooks (husky's generated `.husky/_` is untracked, and `core.hooksPath` may be unset).
// Its tools come from the target's recorded setup, run once per run in that checkout (`openValidationSandbox`, the
// sandbox publication validates in), so neither the hook, its config nor its tools come from the model's commits.
// The gate (every commit message) and the pull request title check share one checkout; a target with no tracked
// hook never opens one.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorExcerpt } from "./error-output.ts";
import type { TitleVerdict } from "./invalid-pr-title.ts";
import { openValidationSandbox } from "./publication-validation.ts";
import type { privateGitSetup } from "./private-git-setup.ts";
import { shellQuote } from "./shell-quote.ts";

const TRACKED_HOOKS = [".husky/commit-msg", ".githooks/commit-msg"];

export interface StartTreeHook {
  /** The hook's verdict on `message`; `not-checked` when the starting commit tracks no `commit-msg` hook. */
  checkMessage(message: string): Promise<TitleVerdict>;
  /** Removes the checkout and its sandbox; safe to call when none was opened. */
  close(): Promise<void>;
}

type StartTreeHookConfig = Omit<
  Parameters<typeof createStartTreeHook>[0],
  "startingCommit"
>;

// The run's one hook checkout, opened for the first starting commit asked for; a different commit is a bug.
export function createRunStartTreeHook(config: StartTreeHookConfig) {
  let current: { commit: string; hook: StartTreeHook } | undefined;
  return {
    at(commit: string) {
      current ??= {
        commit,
        hook: createStartTreeHook({ ...config, startingCommit: commit }),
      };
      if (current.commit !== commit)
        throw new Error("A run has one starting commit");
      return current.hook;
    },
    async close() {
      await current?.hook.close();
    },
  };
}

export function createStartTreeHook({
  sourcePath,
  startingCommit,
  setupCommands,
  diffBase,
  diagnosticsDirectory,
  secrets,
  createSetupPreparer,
  git,
}: {
  sourcePath: string;
  startingCommit: string;
  setupCommands: string[];
  diffBase?: string;
  diagnosticsDirectory?: string;
  secrets: () => readonly string[];
  createSetupPreparer: typeof privateGitSetup;
  git: (cwd: string, ...args: string[]) => string;
}): StartTreeHook {
  const tracked = TRACKED_HOOKS.find((path) => {
    try {
      git(sourcePath, "cat-file", "-e", `${startingCommit}:${path}`);
      return true;
    } catch {
      return false;
    }
  });
  let opened: ReturnType<typeof open> | undefined;
  let messages = 0;

  async function open(path: string) {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "factory-commit-msg-")),
    );
    try {
      const session = await openValidationSandbox(
        {
          sourcePath,
          home: sourcePath,
          commit: startingCommit,
          setupCommands,
          diffBase,
          startingCommit,
          diagnosticsDirectory,
          secrets,
          createSetupPreparer,
          git,
          readonlyMounts: [directory],
        },
        async () => undefined,
      );
      try {
        await session.runSetup();
      } catch (error) {
        await session.close();
        throw error;
      }
      return { session, directory, path };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    async checkMessage(message) {
      if (!tracked) return { outcome: "not-checked" };
      opened ??= open(tracked);
      let hook;
      try {
        hook = await opened;
      } catch (error) {
        throw couldNotRun(tracked, `setup failed: ${causeOf(error)}`);
      }
      const { session, directory } = hook;
      const file = join(directory, `message-${(messages += 1)}`);
      await writeFile(file, `${message}\n`);
      const target = shellQuote(join(session.checkout, tracked));
      // Like husky's runner: the hook's own tools first on PATH; a script with no shebang runs under `sh -e`.
      const result = await session.sandbox.exec(
        `${session.toolchain}
cd ${shellQuote(session.checkout)}
export PATH="$PWD/node_modules/.bin:$PATH"
if [ "$(head -c 2 ${target})" = '#!' ]; then
  [ -x ${target} ] || chmod +x ${target}
  exec ${target} ${shellQuote(file)}
fi
exec sh -e ${target} ${shellQuote(file)}`,
        {},
      );
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
      if (result.exitCode === 0) return { outcome: "passed" };
      // 127 is a command not found; 129-159 is a hook a signal killed (a shell reports 128 plus the signal).
      if (result.exitCode === 127)
        throw couldNotRun(
          tracked,
          `exit 127 (command not found)${output ? `: ${errorExcerpt(output)}` : ""}`,
        );
      if (result.exitCode > 128 && result.exitCode < 160)
        throw couldNotRun(tracked, `killed by signal ${result.exitCode - 128}`);
      return { outcome: "rejected", output: errorExcerpt(output) };
    },
    async close() {
      const hook = await opened?.catch(() => undefined);
      if (!hook) return;
      try {
        await hook.session.close();
      } finally {
        await rm(hook.directory, { recursive: true, force: true });
      }
    },
  };
}

const causeOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function couldNotRun(path: string, cause: string) {
  return new Error(`The ${path} hook could not run: ${cause}`);
}
