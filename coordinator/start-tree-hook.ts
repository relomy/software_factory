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
import { dirname, join } from "node:path";
import { errorExcerpt } from "./error-output.ts";
import { resolveHooksDirectory } from "./hook-gate.ts";
import type { TitleVerdict } from "./invalid-pr-title.ts";
import { openValidationSandbox } from "./publication-validation.ts";
import type { privateGitSetup } from "./private-git-setup.ts";
import { shellQuote } from "./shell-quote.ts";

// What the hook script prints last, with its exit code.
const EXIT_MARKER = "factory-commit-msg-exit=";

// A hook that blocks (a network fetch with no answer) must not hold the gate or the title check for ever.
const HOOK_TIMEOUT_MS = 5 * 60 * 1000;

const TRACKED_HOOKS = [".husky/commit-msg", ".githooks/commit-msg"];

export interface StartTreeHook {
  /** The hook's verdict on `message`; `not-checked` when the starting commit tracks no `commit-msg` hook. */
  checkMessage(message: string): Promise<TitleVerdict>;
  /** Removes the checkout and its sandbox; safe to call when none was opened. */
  close(): Promise<void>;
}

interface StartTreeHookConfig {
  sourcePath: string;
  setupCommands: string[];
  diffBase?: string;
  diagnosticsDirectory?: string;
  secrets: () => readonly string[];
  createSetupPreparer: typeof privateGitSetup;
  git: (cwd: string, ...args: string[]) => string;
}

// The tracked `commit-msg` hook at `startingCommit`, if any. `git ls-tree` prints nothing for an absent path and fails
// for a lookup it cannot answer (a missing commit or repository): that fails the run, it does not mean no hook.
export function trackedHookOf({
  sourcePath,
  startingCommit,
  git,
}: {
  sourcePath: string;
  startingCommit: string;
  git: StartTreeHookConfig["git"];
}) {
  try {
    const { trackedPath } = resolveHooksDirectory(sourcePath, git);
    // Of two tracked hooks, the one in the configured hooks directory is the target's.
    const ordered = [...TRACKED_HOOKS].sort(
      (a, b) =>
        Number(dirname(b) === trackedPath) - Number(dirname(a) === trackedPath),
    );
    return ordered.find((path) =>
      git(sourcePath, "ls-tree", "--name-only", startingCommit, "--", path),
    );
  } catch (error) {
    throw new Error(`The commit-msg hook lookup failed: ${causeOf(error)}`, {
      cause: error,
    });
  }
}

// The run's one hook checkout, opened for the first starting commit asked for; a different commit is a bug.
// `close` runs when the run ends, so a checkout that cannot be removed is reported, never thrown over the run's result.
export function createRunStartTreeHook(
  config: StartTreeHookConfig,
  {
    create = createStartTreeHook,
    report = (message: string) => console.error(message),
  }: {
    create?: (
      config: StartTreeHookConfig & { startingCommit: string },
    ) => StartTreeHook;
    report?: (message: string) => void;
  } = {},
) {
  let current: { commit: string; hook: StartTreeHook } | undefined;
  return {
    at(commit: string) {
      current ??= {
        commit,
        hook: create({ ...config, startingCommit: commit }),
      };
      if (current.commit !== commit)
        throw new Error("A run has one starting commit");
      return current.hook;
    },
    async close() {
      try {
        await current?.hook.close();
      } catch (error) {
        report(
          `The commit-msg hook checkout was not removed: ${causeOf(error)}`,
        );
      }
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
}: StartTreeHookConfig & { startingCommit: string }): StartTreeHook {
  const tracked = trackedHookOf({ sourcePath, startingCommit, git });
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
      const result = await withHookTimeout(
        tracked,
        HOOK_TIMEOUT_MS,
        session.sandbox.exec(
          hookScript({
            toolchain: session.toolchain,
            checkout: session.checkout,
            hook: join(session.checkout, tracked),
            messageFile: file,
          }),
          {},
        ),
      );
      const { exitCode, output } = hookOutcome(tracked, result);
      return hookVerdict(tracked, exitCode, output);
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

// The script that runs the hook on `messageFile`. Like husky's runner: the hook's own tools first on PATH; a script
// with no shebang runs under `sh -e`. A husky 8 hook that sources the generated, untracked `_/husky.sh` cannot run
// here (setup skips `prepare`), so it exits 126 rather than failing every message. The hook runs as a child of the script's shell, not through `exec`: a hook a
// signal killed then reaches `hookVerdict` as 128 plus the signal, and one the shell could not start as 126 or 127.
export function hookScript({
  toolchain,
  checkout,
  hook,
  messageFile,
}: {
  toolchain: string;
  checkout: string;
  hook: string;
  messageFile: string;
}) {
  const target = shellQuote(hook);
  const file = shellQuote(messageFile);
  return `${toolchain}
run() {
  cd ${shellQuote(checkout)}
  export PATH="$PWD/node_modules/.bin:$PATH"
  if grep -q '_/husky.sh' ${target} && [ ! -f "$(dirname ${target})/_/husky.sh" ]; then
    echo "The hook sources _/husky.sh, which husky generates and the starting commit does not track" >&2
    return 126
  fi
  if [ "$(head -c 2 ${target})" = '#!' ]; then
    [ -x ${target} ] || chmod +x ${target}
    ${target} ${file}
  else
    sh -e ${target} ${file}
  fi
}
run
code=$?
printf '\n${EXIT_MARKER}%s\n' "$code"
exit $code`;
}

// `work` settled, or the run fails naming the hook once `ms` pass. The sandbox's close ends a hook still running.
export async function withHookTimeout<T>(
  path: string,
  ms: number,
  work: Promise<T>,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(couldNotRun(path, `timed out after ${ms / 1000} seconds`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The hook's exit code and output from what the sandbox returned. The script ends by printing its own exit code: the
// sandbox reads a shell a signal killed as exit 1 (`proc.exitCode ?? 1`), which would be a rejection. Without the
// printed code the script did not finish, so the run fails naming the hook.
export function hookOutcome(
  path: string,
  result: { exitCode: number; stdout?: string; stderr?: string },
) {
  const stdout = result.stdout ?? "";
  const printed = new RegExp(`\\n${EXIT_MARKER}(\\d+)\\n$`, "u").exec(stdout);
  const output =
    `${printed ? stdout.slice(0, printed.index) : stdout}${result.stderr ?? ""}`.trim();
  if (!printed)
    throw couldNotRun(
      path,
      `did not finish (exit ${result.exitCode})${output ? `: ${errorExcerpt(output)}` : ""}`,
    );
  return { exitCode: Number(printed[1]), output };
}

// The verdict on a hook's exit code: 126 is a hook the shell could not start (not executable, bad interpreter), 127 a
// command not found and 129-159 a hook a signal killed (a shell reports 128 plus the signal). None says anything about
// the message, so the run fails naming the hook. Any other non-zero exit is a rejection.
export function hookVerdict(
  path: string,
  exitCode: number,
  output: string,
): TitleVerdict {
  if (exitCode === 0) return { outcome: "passed" };
  if (exitCode === 126 || exitCode === 127)
    throw couldNotRun(
      path,
      `exit ${exitCode} (${exitCode === 127 ? "command not found" : "could not start"})${output ? `: ${errorExcerpt(output)}` : ""}`,
    );
  if (exitCode > 128 && exitCode < 160)
    throw couldNotRun(path, `killed by signal ${exitCode - 128}`);
  return { outcome: "rejected", output: errorExcerpt(output) };
}

const causeOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function couldNotRun(path: string, cause: string) {
  return new Error(`The ${path} hook could not run: ${cause}`);
}
