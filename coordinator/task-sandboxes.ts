import type { BeforeFailure } from "./before-reasons.ts";
import { closeExecution } from "./execution-cleanup.ts";
import { errorMessageText } from "./error-output.ts";
import type { SandboxMount } from "./native-sandbox-options.ts";
import type { privateGitSetup } from "./private-git-setup.ts";
import { sandboxToolPathSwap } from "./sandbox-tool-path.ts";
import {
  stopTagged as stopHostProcesses,
  tagForBase,
} from "./tagged-processes.ts";
import {
  runSetupCommand,
  setupFailureOf,
  tagHostPreparationFailure,
  type SetupDiagnostic,
} from "./sandbox-setup.ts";
import { shellQuote } from "./shell-quote.ts";

type SetupPreparer = ReturnType<typeof privateGitSetup>;
type PreparedSetup = NonNullable<Awaited<ReturnType<SetupPreparer>>>;
// What `open` reads of a sandbox's options and adds to; the rest passes through to `sandboxProvider`.
type MountedOptions = object & { mounts?: SandboxMount[] };
type SetupSandbox = Parameters<typeof runSetupCommand>[0];
export type OpenSandbox = SetupSandbox & object;
// A worktree as this module reads it: `worktreePath` is absent for one that has no path of its own.
export interface TaskWorktree<S extends OpenSandbox> {
  worktreePath?: string;
  createSandbox(options: { sandbox: unknown }): Promise<S>;
  close(): Promise<unknown>;
}

const prepareWorktreeAt = (
  path?: string,
  prepare?: (path: string) => unknown,
) => (path === undefined ? undefined : prepare?.(path));

// Checkout, setup and server start of the review's diff base share this much time.
export const BASE_CAP_MS = 120_000;
const LATE_BASE_WAIT_MS = 5000;

// The review's diff base, checked out beside the head: where it is on the host (mounted at the same path in the review
// sandbox, its setup run), with the tag its processes carry, the time left of the cap, and the host-side stop of those
// processes; or why there is none (a fixed reason, never a failure).
export type ReviewBase =
  | {
      path: string;
      tag: string;
      remainingMs: () => number;
      stop: () => Promise<void>;
    }
  | BeforeFailure;

const lastLine = (text: string) =>
  firstLine(text.split("\n").findLast((line) => line.trim()) ?? "");
const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 200) ?? "";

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
  sandboxToolPath,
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
  recordBaseCleanup,
  recordTaskWorkspace,
  stopTagged = stopHostProcesses,
  baseCapMs = BASE_CAP_MS,
  lateBaseWaitMs = LATE_BASE_WAIT_MS,
  isAtRevision,
}: {
  createWorktree: (options: {
    cwd: string;
    branchStrategy: { type: "branch"; branch: string; baseBranch?: string };
  }) => Promise<TaskWorktree<S>>;
  worktree: { cwd: string; branch: string; baseBranch?: string };
  sandboxProvider: (options: O) => unknown;
  // Goes first on the host PATH while each sandbox of `scope` opens, whenever it opens (see `sandbox-tool-path.ts`).
  sandboxToolPath?: (scope: string) => string;
  optionsFor: (scope: string) => O;
  // Removes the worktree and branch; with no `worktreePath`, every worktree that has the branch checked out.
  discardWorktree?: (target: {
    worktreePath?: string;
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
  // Where a failure to clean up the review's base goes. It only records: the base is best effort, and what it leaves
  // behind never fails the run, its close or its lease.
  recordBaseCleanup?: (note: string) => unknown;
  recordTaskWorkspace?: (worktreePath: string | undefined) => unknown;
  // Stops, from the host, the processes that carry a tag (the review's base setup and server).
  stopTagged?: (tag: string) => Promise<void>;
  baseCapMs?: number;
  // How long `close` waits for a base checkout that outlasted the cap.
  lateBaseWaitMs?: number;
  // Whether the worktree's checkout is at the revision it was asked for.
  isAtRevision?: (worktreePath: string, revision: string) => boolean;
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
    await recordTaskWorkspace?.(worktree.worktreePath);
    await prepareWorktreeAt(worktree.worktreePath, prepareWorktree);
  } catch (error) {
    if (!preserveWorktree) await worktree.close();
    throw error;
  }
  let setupAttempt = 0;
  let cleanupFailure: unknown;
  const preparedInputs = new WeakMap<S, PreparedSetup>();
  // Errors of `createSandbox` itself, which is where a refused mount shows, as against the setup that follows.
  const openFailures = new WeakSet<object>();
  // Base worktrees whose checkout outlasted the cap and are removed when they arrive; `close` waits for them.
  const lateBases = new Set<Promise<unknown>>();
  const noteBase = (error: unknown) => {
    void (async () => recordBaseCleanup?.(errorMessageText(error)))().catch(
      () => {},
    );
  };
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
          sandboxRoots: options.mounts?.map((mount) => mount.hostPath),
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
      sandbox = await sandboxToolPathSwap(
        sandboxToolPath,
        scope,
      )(() => on.createSandbox({ sandbox: sandboxProvider(options) }));
    } catch (error) {
      await input?.cleanup();
      if (typeof error === "object" && error !== null) openFailures.add(error);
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

  // The repository's setup, run in the base worktree through the review sandbox that has it mounted. Each command
  // carries `tag`, so the host can stop what a timeout or the cap leaves running.
  const setUpBase = async (
    sandbox: S,
    path: string,
    {
      tag,
      cap,
      stop,
      stopUnconfirmed,
      remainingMs,
    }: {
      tag: string;
      cap: AbortSignal;
      stop: () => Promise<void>;
      stopUnconfirmed: () => Promise<void>;
      remainingMs: () => number;
    },
  ): Promise<ReviewBase> => {
    const attempt = ++setupAttempt;
    const interrupt = AbortSignal.any(signal ? [signal, cap] : [cap]);
    for (const [index, command] of setupCommands.entries())
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Setup commands depend on the preceding command completing.
        await runSetupCommand(
          sandbox,
          `: ${tag}; cd ${shellQuote(path)} && ${command}`,
          {
            scope: "review-base",
            attempt,
            commandIndex: index + 1,
            workingDirectory: path,
            setupTimeoutMs: setupTimeoutMs!,
            signal: interrupt,
          },
        );
      } catch (error) {
        signal?.throwIfAborted();
        const failure = setupFailureOf(error);
        const capped = cap.aborted;
        // The abandoned command keeps running in the sandbox until something stops it.
        if (capped || failure?.timedOut) await stopUnconfirmed();
        if (capped) return { reason: "time-cap" };
        if (failure?.timedOut) return { reason: "setup-timed-out" };
        return {
          reason: "install-failed",
          detail: lastLine(failure?.output ?? errorMessageText(error)),
        };
      }
    return { path, tag, remainingMs, stop };
  };

  let activeChecks: S | undefined;
  let activeReview: S | undefined;
  return {
    model,
    // The host path of the task worktree the model, checks and review sandboxes operate in.
    worktreePath: worktree.worktreePath,
    // A sandbox for one review phase, on the task worktree, whose options are `grant`ed what no other sandbox of the
    // run has. Closed when `use` settles, and by the host as soon as `signal` aborts: the run's deadline does not
    // rely on the native run stopping its own processes.
    //
    // With `base`, the review's diff base is checked out as a second worktree (branch `<branch>-before`, any leftover of
    // an earlier review removed first), mounted into this sandbox only, and given the repository's setup; `use` gets
    // where it is, or why it is not. Checkout, setup and the server start share `baseCapMs`; at the cap the setup's
    // processes are stopped and the review goes on without a base. A refused mount opens the sandbox once more without
    // it. Nothing about the base can fail the review: only an abort ends it early, and a second failed open is the
    // review's own. The base's processes are stopped from the host when `use` settles; the worktree and branch are
    // removed after that and the sandbox's close, or kept and reported when a stop cannot be confirmed.
    async withReviewSandbox<Result>(
      grant: (options: O) => O,
      use: (sandbox: S, base?: ReviewBase) => Promise<Result>,
      {
        reviewSignal,
        base,
      }: { reviewSignal?: AbortSignal; base?: { revision: string } } = {},
    ): Promise<Result> {
      const beforeBranch = `${branch}-before`;
      const startedAt = Date.now();
      const remainingMs = () =>
        Math.max(0, baseCapMs - (Date.now() - startedAt));
      const cap = new AbortController();
      const capTimer = base
        ? setTimeout(() => cap.abort(), baseCapMs)
        : undefined;
      const capReached = new Promise<"cap">((resolve) =>
        cap.signal.addEventListener("abort", () => resolve("cap"), {
          once: true,
        }),
      );
      const tag = tagForBase();
      let before: TaskWorktree<S> | undefined;
      let failure: BeforeFailure | undefined;
      // Set when the base's processes cannot be confirmed stopped: its worktree and branch stay.
      let baseKept = false;
      const removeBase = async (checkout: TaskWorktree<S>) => {
        await checkout.close();
        await discardWorktree?.({
          worktreePath: checkout.worktreePath,
          branch: beforeBranch,
        });
      };
      if (base) {
        // A branch or worktree left by a crashed or earlier review would be reused at its old commit. Its removal is part
        // of the checkout: both share the cap and end on an abort.
        const creating = (async () => {
          try {
            await discardWorktree?.({ branch: beforeBranch });
          } catch (error) {
            noteBase(error);
          }
          return createWorktree({
            cwd,
            branchStrategy: {
              type: "branch",
              branch: beforeBranch,
              baseBranch: base.revision,
            },
          });
        })();
        const ending = AbortSignal.any(
          [reviewSignal, signal].filter((item) => item !== undefined),
        );
        const aborted = new Promise<"abort">((resolve) => {
          ending.addEventListener("abort", () => resolve("abort"), {
            once: true,
          });
          if (ending.aborted) resolve("abort");
        });
        const created = await Promise.race([
          creating.then(
            (checkout) => ({ checkout }),
            (error: unknown) => ({ error }),
          ),
          capReached,
          aborted,
        ]);
        if (created === "cap" || created === "abort") {
          const late = creating
            .then(removeBase)
            .catch(noteBase)
            .finally(() => lateBases.delete(late));
          lateBases.add(late);
          if (created === "abort") {
            clearTimeout(capTimer);
            ending.throwIfAborted();
          }
          failure = { reason: "time-cap" };
        } else if ("error" in created) {
          if (ending.aborted) clearTimeout(capTimer);
          ending.throwIfAborted();
          failure = {
            reason: "checkout-failed",
            detail: firstLine(errorMessageText(created.error)),
          };
        } else {
          before = created.checkout;
          if (!before.worktreePath)
            failure = { reason: "checkout-failed", detail: "no path" };
          else if (
            isAtRevision &&
            !isAtRevision(before.worktreePath, base.revision)
          )
            failure = { reason: "wrong-commit" };
        }
      }
      const beforePath = before?.worktreePath;
      let mountBase = Boolean(beforePath && !failure);
      const mounted = (options: O): O => {
        const granted = grant(options);
        return mountBase
          ? {
              ...granted,
              mounts: [
                ...(granted.mounts ?? []),
                { hostPath: beforePath!, sandboxPath: beforePath! },
              ],
            }
          : granted;
      };
      // Stops the base's processes from the host. A stop that cannot be confirmed keeps the worktree and branch, and is
      // recorded: the base is best effort, so this never fails the run.
      const stopUnconfirmed = async () => {
        try {
          await stopTagged(tag);
        } catch (error) {
          const kept = new Error(
            `${errorMessageText(error)}; the review's base worktree ${beforePath ?? ""} and branch ${beforeBranch} are kept`,
            { cause: error },
          );
          baseKept = true;
          noteBase(kept);
        }
      };
      let sandbox: S | undefined;
      try {
        try {
          sandbox = await open("review", worktree, undefined, "HEAD", mounted);
        } catch (error) {
          if (
            !mountBase ||
            !(
              typeof error === "object" &&
              error !== null &&
              openFailures.has(error)
            ) ||
            reviewSignal?.aborted ||
            signal?.aborted
          )
            throw error;
          // The base is best effort: open once more without it. A second failure is the review's own.
          mountBase = false;
          failure = {
            reason: "mount-refused",
            detail: firstLine(errorMessageText(error)),
          };
          sandbox = await open("review", worktree, undefined, "HEAD", mounted);
        }
        activeReview = sandbox;
        const opened = sandbox;
        // The outcome is cached, so `closeSandbox` below sees and records a failure of this close.
        const expire = () => void closeExecution(opened).catch(() => {});
        reviewSignal?.addEventListener("abort", expire, { once: true });
        try {
          reviewSignal?.throwIfAborted();
          let result: ReviewBase | undefined;
          if (base)
            result =
              failure ??
              (await setUpBase(opened, beforePath!, {
                tag,
                cap: cap.signal,
                stop: () => stopTagged(tag),
                stopUnconfirmed,
                remainingMs,
              }));
          clearTimeout(capTimer);
          return await use(opened, result);
        } finally {
          reviewSignal?.removeEventListener("abort", expire);
          if (base) await stopUnconfirmed();
          if (activeReview === opened) {
            await closeSandbox(opened);
            activeReview = undefined;
          }
        }
      } finally {
        clearTimeout(capTimer);
        if (before) {
          // Once more after the sandbox closed: removal waits for processes confirmed stopped.
          await stopUnconfirmed();
          if (!cleanupFailure && !baseKept) {
            try {
              await removeBase(before);
            } catch (error) {
              // Best effort: a base that is not cleaned up costs disk, not the review.
              noteBase(error);
            }
          }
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
              worktreePath: baseline.worktreePath,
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
      if (lateBases.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        const waited = await Promise.race([
          Promise.allSettled(lateBases).then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), lateBaseWaitMs);
          }),
        ]);
        clearTimeout(timer);
        if (!waited)
          noteBase(
            `the review's base checkout was still being created ${lateBaseWaitMs} ms after the review ended; its worktree and branch ${branch}-before may be left`,
          );
      }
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
          discardWorktree?.({ worktreePath: worktree.worktreePath, branch }),
        );
      if (failures.length > 0) throw failures[0];
    },
  };
}
