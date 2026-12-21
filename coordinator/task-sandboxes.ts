import { closeExecution } from "./execution-cleanup.ts";
import type { privateGitSetup } from "./private-git-setup.ts";
import {
  runSetupCommand,
  tagHostPreparationFailure,
  type SetupDiagnostic,
} from "./sandbox-setup.ts";

type SetupPreparer = ReturnType<typeof privateGitSetup>;
type PreparedSetup = NonNullable<Awaited<ReturnType<SetupPreparer>>>;
type Mount = { hostPath: string; sandboxPath: string; readonly?: boolean };
// What `open` reads of a sandbox's options and adds to; the rest passes through to `sandboxProvider`.
type MountedOptions = object & { mounts?: Mount[] };
type SetupSandbox = Parameters<typeof runSetupCommand>[0];
export type OpenSandbox = SetupSandbox & object;
// A worktree as this module reads it: `worktreePath` is absent for one that has no path of its own.
export interface TaskWorktree<S extends OpenSandbox> {
  worktreePath?: string;
  createSandbox(options: { sandbox: unknown }): Promise<S>;
  close(): Promise<unknown>;
}

// One task worktree, with Sandcastle sandboxes on it: `model` for every model phase and git/status read, a checks
// sandbox per checks attempt (`withChecks`) for deterministic check commands, and a review sandbox for a review that
// needs more than the model sandbox has (`withReviewSandbox`). They differ only in the options `optionsFor(scope)`
// returns, which is how the host /tmp mount reaches checks and never the model, and in the review sandbox's grant.
// Callers see sandboxes, not worktree plumbing.
//
// `prepareWorktree(worktreePath)`, when given, runs once on the host right after the task worktree exists. A throw
// fails the open with the worktree closed.
//
// `setupCommands` (the repo's `.factory.json` setup) run in order in every sandbox, right after it opens and
// before it is handed out: once in the model sandbox, and again in each checks sandbox (opened fresh per attempt,
// so setup sees the current head) and each baseline sandbox. A non-zero exit, `setupTimeoutMs` (required when
// there are commands), or an aborted `signal` fails the open with that sandbox closed and nothing cached. They
// run through `exec`, not Sandcastle's `createSandbox` hooks: probed on Seatbelt, 0.14.0 hooks ignore a non-zero
// exit and `timeoutMs` and run entries in parallel. The model and checks sandboxes share the task worktree, so
// setup's files are visible across them; the baseline sandbox has its own worktree and gets its own setup.
export async function openTaskSandboxes<
  S extends OpenSandbox,
  O extends MountedOptions,
>({
  createWorktree,
  worktree: { cwd, branch, baseBranch },
  sandboxProvider,
  optionsFor,
  discardWorktree,
  setupCommands = [],
  setupTimeoutMs,
  recordSetup,
  recordModelSetup,
  prepareWorktree,
  prepareSetup,
  signal,
  preserveWorktree = false,
  preserveBaselineWorktree = false,
  onCleanupFailure,
  recordTaskWorkspace,
}: {
  createWorktree: (options: {
    cwd: string;
    branchStrategy: { type: "branch"; branch: string; baseBranch?: string };
  }) => Promise<TaskWorktree<S>>;
  worktree: { cwd: string; branch: string; baseBranch?: string };
  sandboxProvider: (options: O) => unknown;
  optionsFor: (scope: string) => O;
  discardWorktree?: (target: {
    worktreePath: string;
    branch: string;
  }) => unknown;
  setupCommands?: string[];
  setupTimeoutMs?: number;
  recordSetup?: (record: SetupDiagnostic) => unknown;
  recordModelSetup?: (record: SetupDiagnostic) => unknown;
  prepareWorktree?: (worktreePath: string) => unknown;
  prepareSetup?: SetupPreparer;
  signal?: AbortSignal;
  preserveWorktree?: boolean;
  preserveBaselineWorktree?: boolean;
  onCleanupFailure?: (error: unknown) => unknown;
  recordTaskWorkspace?: (worktreePath: string) => unknown;
}) {
  if (
    setupCommands.length > 0 &&
    !(Number.isFinite(setupTimeoutMs) && setupTimeoutMs! > 0)
  )
    throw new Error(
      "Setup commands require a positive setupTimeoutMs time limit",
    );
  const worktree = await createWorktree({
    cwd,
    branchStrategy: { type: "branch", branch, baseBranch },
  });
  // Host-side work on the new task worktree, before any sandbox opens or setup runs in it (for example the hooks
  // the sandbox's commits need). Not run for a baseline worktree, which no model commits in.
  try {
    await recordTaskWorkspace?.(worktree.worktreePath!);
    await prepareWorktree?.(worktree.worktreePath!);
  } catch (error) {
    if (!preserveWorktree) await worktree.close();
    throw error;
  }
  let setupAttempt = 0;
  let cleanupFailure: unknown;
  const preparedInputs = new WeakMap<S, PreparedSetup>();
  const closeSandbox = async (sandbox: S) => {
    try {
      await closeExecution(sandbox);
      await preparedInputs.get(sandbox)?.cleanup();
    } catch (error) {
      cleanupFailure ??= error;
      onCleanupFailure?.(error);
      throw error;
    }
  };
  // A sandbox on `on` with the setup already run in it; a setup failure closes it before rethrowing.
  const open = async (
    scope: string,
    on: TaskWorktree<S>,
    observeSetup: ((record: SetupDiagnostic) => unknown) | undefined,
    revision = "HEAD",
    grant: (options: O) => O = (options) => options,
  ) => {
    const options = grant(optionsFor(scope));
    let input: PreparedSetup | undefined;
    if (setupCommands.length)
      try {
        input = await prepareSetup?.({
          cwd: on.worktreePath ?? cwd,
          revision,
          signal,
          sandboxRoots: options.mounts?.map((mount: Mount) => mount.hostPath),
        });
      } catch (error) {
        // Tagged so a caller that can go on without setup knows the host failed, not the sandbox or the model.
        throw signal?.aborted ? error : tagHostPreparationFailure(error);
      }
    if (input)
      options.mounts = [
        ...(options.mounts ?? []),
        {
          hostPath: input.directory,
          sandboxPath: input.directory,
          readonly: true,
        },
      ];
    let sandbox: S;
    try {
      sandbox = await on.createSandbox({ sandbox: sandboxProvider(options) });
    } catch (error) {
      await input?.cleanup();
      throw error;
    }
    if (input) preparedInputs.set(sandbox, input);
    const attempt = ++setupAttempt;
    try {
      for (const [index, command] of setupCommands.entries())
        // oxlint-disable-next-line eslint/no-await-in-loop -- Setup commands depend on the preceding command completing.
        await runSetupCommand(sandbox, command, {
          scope,
          attempt,
          commandIndex: index + 1,
          workingDirectory: on.worktreePath ?? cwd,
          gitConfig: input?.gitConfig,
          preparedGitOrigins: input?.gitOrigins,
          setupTimeoutMs: setupTimeoutMs!,
          signal,
          recordSetup(record) {
            observeSetup?.(record);
            return recordSetup?.(record);
          },
        });
    } catch (error) {
      await closeSandbox(sandbox);
      throw error;
    }
    return sandbox;
  };

  let model: S;
  try {
    model = await open("model", worktree, recordModelSetup, baseBranch);
  } catch (error) {
    // Nothing is left open: the sandbox is already closed, so only the worktree remains.
    if (!preserveWorktree && !cleanupFailure) await worktree.close();
    throw error;
  }

  let activeChecks: S | undefined;
  let activeReview: S | undefined;
  return {
    model,
    // The host path of the task worktree the model, checks and review sandboxes operate in.
    worktreePath: worktree.worktreePath,
    // A sandbox for one review phase, on the task worktree, whose options are `grant`ed what no other sandbox of the
    // run has. Closed when `use` settles, and by the host as soon as `signal` aborts: the run's deadline does not
    // rely on the native run stopping its own processes.
    async withReviewSandbox<Result>(
      grant: (options: O) => O,
      use: (sandbox: S) => Promise<Result>,
      { reviewSignal }: { reviewSignal?: AbortSignal } = {},
    ): Promise<Result> {
      const sandbox = await open("review", worktree, undefined, "HEAD", grant);
      activeReview = sandbox;
      // The outcome is cached, so `closeSandbox` below sees and records a failure of this close.
      const expire = () => closeExecution(sandbox).catch(() => {});
      reviewSignal?.addEventListener("abort", expire, { once: true });
      try {
        reviewSignal?.throwIfAborted();
        return await use(sandbox);
      } finally {
        reviewSignal?.removeEventListener("abort", expire);
        if (activeReview === sandbox) {
          await closeSandbox(sandbox);
          activeReview = undefined;
        }
      }
    },
    // A fresh checks sandbox (setup run in it) for one checks attempt, closed when `use` settles. Nothing is
    // cached: a failed open leaves nothing behind, and the next attempt sets up again against the current head.
    // Opened only for checks, so model phases never get a /tmp-capable sandbox.
    async withChecks<Result>(
      use: (sandbox: S) => Promise<Result>,
      observeSetup?: (record: SetupDiagnostic) => unknown,
    ): Promise<Result> {
      const sandbox = await open("checks", worktree, observeSetup);
      activeChecks = sandbox;
      try {
        return await use(sandbox);
      } finally {
        // `close()` may already have closed it (a timed-out check closes the run's sandboxes).
        if (activeChecks === sandbox) {
          await closeSandbox(sandbox);
          activeChecks = undefined;
        }
      }
    },
    // A throwaway checks sandbox on its own worktree at `commit` (a branch `<branch>-baseline` created at that
    // commit), for re-running checks against a baseline. The task worktree is never moved, so the model's
    // commits and files are untouched. `aroundChecks` covers setup, use and sandbox close, after host ref
    // creation and before host disposal. Retained baseline refs remain protected during sandbox execution.
    // Unless preservation is requested, `discardWorktree` removes the worktree and branch after use.
    async withBaselineChecks<Result>(
      commit: string,
      use: (sandbox: S) => Promise<Result>,
      aroundChecks: (work: () => Promise<Result>) => Promise<Result> = (work) =>
        work(),
      observeSetup?: (record: SetupDiagnostic) => unknown,
    ): Promise<Result> {
      const baselineBranch = `${branch}-baseline`;
      const baseline = await createWorktree({
        cwd,
        branchStrategy: {
          type: "branch",
          branch: baselineBranch,
          baseBranch: commit,
        },
      });
      try {
        return await aroundChecks(async () => {
          const sandbox = await open("checks", baseline, observeSetup, commit);
          try {
            return await use(sandbox);
          } finally {
            await closeSandbox(sandbox);
          }
        });
      } finally {
        if (!cleanupFailure && !preserveBaselineWorktree) {
          try {
            await baseline.close();
          } finally {
            await discardWorktree?.({
              worktreePath: baseline.worktreePath!,
              branch: baselineBranch,
            });
          }
        }
      }
    },
    // `discard` also removes the task worktree and branch that Sandcastle keeps when the worktree is dirty, for a
    // run that will not use them again.
    async close({ discard = false }: { discard?: boolean } = {}) {
      const failures: unknown[] = [];
      const attempt = async (close: () => unknown) => {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      };
      const scoped = [activeChecks, activeReview].filter(Boolean) as S[];
      await Promise.all(
        [...scoped, model].map((sandbox) =>
          attempt(() => closeSandbox(sandbox)),
        ),
      );
      if (cleanupFailure) throw cleanupFailure;
      activeChecks = undefined;
      activeReview = undefined;
      if (!preserveWorktree) await attempt(() => worktree.close());
      if (discard && !preserveWorktree && failures.length === 0)
        await attempt(async () =>
          discardWorktree?.({ worktreePath: worktree.worktreePath!, branch }),
        );
      if (failures.length > 0) throw failures[0];
    },
  };
}
