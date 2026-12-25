// Activity label synchronisation: observe the remote label, apply only the named delta, verify, all inside one budget.
// Reporting is ancillary: every failure here is contained and never changes how an execution ends.
import { stat } from "node:fs/promises";
import type { WriterIdentity } from "../writer-session.ts";
import type { ActivityTarget } from "./activity-target.ts";
import { isMissing } from "../missing-file.ts";

export const ACTIVITY_LABEL = "agent:in-progress";
export const ATTENTION_LABEL = "agent:needs-attention";
/** The label an Explore leaves when its verdict wants the owner; nothing removes it but the owner. */
export const DECISION_LABEL = "needs-decision";
// One small total budget per synchronization (observe, delta, verify and at most one fresh retry).
export const SYNC_BUDGET_MS = 10_000;
const DETAIL_LIMIT = 300;

/** The request every label operation takes. */
interface LabelRequest {
  repo: string;
  issue: number;
  signal: AbortSignal;
}

/** An add or remove also names the label. */
interface NamedLabelRequest extends LabelRequest {
  label: string;
}

/** The label operations of an injected tracker. */
interface Tracker {
  readIssueLabels(request: LabelRequest): Promise<string[]>;
  addIssueLabel(request: NamedLabelRequest): Promise<unknown>;
  removeIssueLabel(request: NamedLabelRequest): Promise<unknown>;
}

/** What a `createTracker` returns: a bare tracker, or `{ tracker, identity }`. */
export interface CreatedTracker extends Partial<Tracker> {
  tracker?: Tracker;
  identity?: WriterIdentity | null;
}

/** What a `createTracker` may hand back, before `normalizeCreatedTracker` reads it. */
export type MadeTracker = CreatedTracker | null | undefined;

/** The current authoritative local facts: the explicit source and whether the label should be present. */
interface ActivityFacts {
  target: Pick<ActivityTarget, "repo" | "number">;
  desired: "present" | "absent";
}

/** A bounded diagnostic about one label attempt. */
interface Diagnostic {
  operation: string;
  status: string;
  detail?: string;
}

/** A diagnostic as it is saved with a run: `at` and `attempt` are added then. */
export type SavedDiagnostic = Diagnostic & { at?: string; attempt?: string };

/**
 * Normalizes what a `createTracker` returns: a bare tracker, or `{ tracker, identity }` when the transport was built
 * for one run alone. Returns `{ tracker, identity? }` (identity as `{ mode, login }`), or undefined for no tracker.
 */
export function normalizeCreatedTracker(
  made: CreatedTracker | null | undefined,
) {
  if (!made) return undefined;
  if (typeof made.readIssueLabels === "function")
    return { tracker: made as Tracker };
  const { tracker, identity } = made;
  return {
    tracker,
    ...(identity ? { identity } : {}),
  };
}

export const bounded = (value: unknown) => {
  const text = value instanceof Error ? value.message : String(value ?? "");
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text;
};

// Runs `work` but gives up when the budget signal aborts, even when the transport ignores the signal. A detached
// transport call can still take effect remotely, but nothing local continues from it.
function within<T>(signal: AbortSignal, work: () => T | Promise<T>) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(work)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Brings the remote label in line with current local facts: observe, apply only the named delta, verify.
 * The caller owns the directory lease (nothing here acquires one) and never sees a throw from this function.
 *
 * - `createTracker({ signal })` builds `{ readIssueLabels, addIssueLabel, removeIssueLabel }` (each takes
 *   `{ repo, issue, signal }`; add and remove also take `label`). It runs inside the budget and is contained; a
 *   construction still running when `signal` aborts must not change local state afterwards.
 * - `loadFacts()` reloads the current authoritative local facts: `{ target, desired: "present" | "absent" }`,
 *   or null when no safe decision exists. It runs again before every retry.
 * - `record(diagnostic)` saves the bounded latest diagnostic. A failed save before a mutation skips the
 *   mutation; a failed save afterwards means the effect is never claimed confirmed.
 *
 * Returns `{ status, detail }`: `confirmed`, `unchanged`, `skipped`, `failed` or `unknown`. These describe the
 * transport attempt only; they are never a lifecycle state.
 */
export async function synchronizeActivity({
  createTracker,
  loadFacts,
  record,
  label = ACTIVITY_LABEL,
  budgetMs = SYNC_BUDGET_MS,
}: {
  createTracker: (options: {
    signal: AbortSignal;
  }) => Tracker | undefined | Promise<Tracker | undefined>;
  loadFacts: () => Promise<ActivityFacts | null>;
  record: (diagnostic: Diagnostic & { at: string }) => unknown;
  label?: string;
  budgetMs?: number;
}) {
  const budget = new AbortController();
  const timer = setTimeout(
    () => budget.abort(new Error(`synchronization exceeded ${budgetMs} ms`)),
    budgetMs,
  );
  const { signal } = budget;
  const save = async (diagnostic: Diagnostic) => {
    try {
      await record({ ...diagnostic, at: new Date().toISOString() });
      return true;
    } catch {
      return false;
    }
  };
  let operation = "observe";
  // True while a mutation may have taken effect that no observation has yet judged.
  let uncertain = false;
  try {
    const tracker = await within(signal, () => createTracker({ signal }));
    if (!tracker) return { status: "skipped", detail: "no tracker available" };
    for (let pass = 0; pass < 2; pass += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      const facts = await loadFacts();
      if (!facts) return { status: "skipped", detail: "no safe local facts" };
      const { target } = facts;
      const want = facts.desired === "present";
      operation = want ? "add" : "remove";
      const request = { repo: target.repo, issue: target.number, signal };
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      const current = await within(signal, () =>
        tracker.readIssueLabels(request),
      );
      if (current.includes(label) === want) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        await save({ operation, status: "unchanged" });
        return { status: "unchanged" };
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      if (!(await save({ operation, status: "pending" })))
        return {
          status: "failed",
          detail: "the attempt could not be recorded; nothing was changed",
        };
      let mutationError;
      uncertain = true;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        await within(signal, () =>
          want
            ? tracker.addIssueLabel({ ...request, label })
            : tracker.removeIssueLabel({ ...request, label }),
        );
      } catch (error) {
        // The effect may have happened: only the next observation decides, never a replay.
        mutationError = error;
        if (signal.aborted) throw error;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
      const verified = await within(signal, () =>
        tracker.readIssueLabels(request),
      );
      uncertain = false;
      if (verified.includes(label) === want) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Re-read and persist label facts in order before any next mutation or retry.
        return (await save({ operation, status: "confirmed" }))
          ? { status: "confirmed" }
          : {
              status: "unknown",
              detail: "the confirmation could not be recorded",
            };
      }
      if (pass === 1 || signal.aborted)
        throw mutationError ?? new Error("the label did not reach its target");
    }
    return { status: "failed", detail: "unreachable" };
  } catch (error) {
    const status = signal.aborted || uncertain ? "unknown" : "failed";
    await save({ operation, status, detail: bounded(error) });
    return { status, detail: bounded(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a state directory is the canonical one, by physical identity (device and inode, following symlinks and
 * ancestor aliases), never by comparing paths. An absent canonical directory is not created: the run is simply
 * alternate. Any other inspection failure is reported as unverifiable.
 */
export async function resolveActivityScope({
  stateDirectory,
  canonicalDirectory,
}: {
  stateDirectory: string;
  canonicalDirectory: string;
}) {
  let canonical;
  try {
    canonical = await stat(canonicalDirectory, { bigint: true });
  } catch (error) {
    if (isMissing(error, { notADirectory: true }))
      return { managed: false, reason: "alternate-state-directory" };
    return { managed: false, reason: "scope-unverifiable" };
  }
  try {
    const current = await stat(stateDirectory, { bigint: true });
    return current.dev === canonical.dev && current.ino === canonical.ino
      ? { managed: true }
      : { managed: false, reason: "alternate-state-directory" };
  } catch {
    return { managed: false, reason: "scope-unverifiable" };
  }
}
