// Activity: the coordinator-owned `agent:in-progress` label on a run's activity target. An issue run labels its
// source issue; a Review labels the pull request it reviews.
//
// The label describes managed executions only: runs whose state directory is the canonical one (by physical
// identity), so it is never a claim about unmanaged runs, other hosts or global inactivity. Reporting is
// ancillary: every failure here is contained and never changes how an execution ends.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { recordKind } from "./execution-run.ts";
import {
  assertCanonicalAdmission,
  issueNeedsAttention,
  recordEnded,
  type FactsRecord,
} from "./activity/record-state.ts";
import { updateBranchSetAttention } from "./activity/attention-evidence.ts";
import {
  savedSourceAssociation,
  type SourceIssue,
} from "./activity/source-association.ts";
import {
  describeActivityTarget,
  resolveActivityTarget,
  savedActivityTarget,
  type ActivityTarget,
} from "./activity/activity-target.ts";
import {
  ACTIVITY_LABEL,
  ATTENTION_LABEL,
  SYNC_BUDGET_MS,
  bounded,
  normalizeCreatedTracker,
  resolveActivityScope,
  synchronizeActivity,
  type MadeTracker,
  type SavedDiagnostic,
} from "./activity/synchronisation.ts";
import type { WriterIdentity } from "./writer-session.ts";

export {
  assertSourceAssociation,
  describeSourceIssue,
  isSourceAssociation,
  normalizeSourceIssue,
  parseSourceIssueFlag,
  sameSourceIssue,
  savedSourceAssociation,
  taskSourceIssue,
} from "./activity/source-association.ts";
export {
  assertSavedActivityTarget,
  describeActivityTarget,
  pullRequestTarget,
  savedActivityTarget,
  type ActivityTarget,
} from "./activity/activity-target.ts";
export {
  abandonmentEvidence,
  assertCanonicalAdmission,
  exploreFinalEnded,
  exploreResolved,
  issueNeedsAttention,
  recordEnded,
  recordResolved,
  updateBranchEnded,
} from "./activity/record-state.ts";
export {
  ACTIVITY_LABEL,
  ATTENTION_LABEL,
  SYNC_BUDGET_MS,
  normalizeCreatedTracker,
  resolveActivityScope,
  synchronizeActivity,
} from "./activity/synchronisation.ts";

/** The injected activity request: the explicit source, the label transport and the reporting hooks. */
export interface ActivityRequest {
  source?: SourceIssue | null;
  /** The item the labels are written to; absent, the source issue is the target. */
  target?: ActivityTarget;
  /** The run is a Review: with no target it has none, never the source issue. */
  review?: boolean;
  skipReason?: string;
  /** Builds the label transport for the run's effective target. */
  createTracker: (request: { target: ActivityTarget }) => unknown;
  canonicalDirectory: string;
  warn?: (message: string) => void;
  budgetMs?: number;
  bookkeeping?: (diagnostic: SavedDiagnostic, save: () => unknown) => unknown;
  /** Clear a stale `agent:needs-attention` at admission and again at a clean end: a Review and an issue run. */
  clearAttention?: boolean;
  /** An `update-branch` run: no clearing at admission, and a clean end removes the label only when an earlier
   * `update-branch` run added it (`updateBranchSetAttention`). It never clears one a Review or a person set. */
  clearOwnAttention?: boolean;
}

/** The activity facts a run record carries for the current attempt (and its latest diagnostics). */
interface ActivityAttempt {
  label?: string;
  policy?: string;
  skipReason?: string;
  attempt?: string;
  managesAttention?: boolean;
  acceptedAt?: string;
  sync?: SavedDiagnostic | null;
  attentionSync?: SavedDiagnostic | null;
}

/** The fields of a run record that this lifecycle controller reads and writes. */
interface ActivityRunState {
  status?: string;
  publicationNeedsAttention?: unknown;
  sourceAssociation?: SourceIssue | null;
  activityTarget?: ActivityTarget | null;
  activity?: ActivityAttempt | null;
  activityHistory?: unknown[];
  events?: unknown[];
  writerIdentity?: WriterIdentity | null;
}

type AcceptedState = ActivityRunState & { activity: ActivityAttempt };

const SKIP_EXPLANATIONS: Record<string, string> = {
  "alternate-state-directory":
    "the state directory is not the canonical one, so this run is unmanaged",
  "scope-unverifiable":
    "the state directory's scope could not be verified, so it is treated as unmanaged",
  "no-writers": "--no-writers makes no GitHub writes",
  replay: "a review replay makes no GitHub writes",
  fixture: "the fixture runner makes no GitHub writes",
  "missing-association":
    "no explicit source issue or pull request is associated with this run",
};

// The target saved with this run's own record, or undefined for a new record. A legacy record reads as its issue.
async function savedTarget(statePath: string, taskId: string) {
  try {
    const saved = JSON.parse(await readFile(statePath, "utf8")) as {
      taskId?: unknown;
      activityTarget?: unknown;
      sourceAssociation?: unknown;
    };
    return saved?.taskId === taskId ? savedActivityTarget(saved) : undefined;
  } catch {
    return undefined;
  }
}

/** The warning for a label write that failed or whose result is unknown, with the repair to make by hand. */
function syncWarning({
  label,
  want,
  ended,
  target,
  outcome,
}: {
  label: string;
  want: "present" | "absent";
  ended: boolean;
  target: ActivityTarget | undefined;
  outcome: { status: string; detail?: string };
}) {
  // Labels never gate execution (ADR 0007): fix them by hand; a clear at admission depends on the final outcome.
  const atAdmission = label === ATTENTION_LABEL && !ended;
  const onTarget = target ? ` on ${describeActivityTarget(target)}` : "";
  const operation = `${want === "present" ? "add" : "removal"}${atAdmission ? " at admission" : ""}`;
  const correction = atAdmission
    ? `keep the ${label} label in GitHub only if the final saved outcome needs attention, and remove it otherwise`
    : `${want === "present" ? "add the" : "remove the stale"} ${label} label in GitHub`;
  const repair =
    ended || atAdmission
      ? `; after \`status\` shows the execution ended (or after \`abandon\`), ${correction}`
      : "";
  return `Activity label ${label}${onTarget} ${operation} ${outcome.status}${outcome.detail ? `: ${outcome.detail}` : ""}; execution is unaffected${repair}`;
}

/**
 * Decides this execution's policy under the lease and returns its lifecycle controller. Throws only for an
 * admission refusal of a managed run. `accept` saves association, policy and attempt, then adds the label;
 * `finalize` removes it from a saved terminal outcome. Neither throws.
 */
export async function admitActivity({
  activity,
  stateDirectory,
  taskId,
  statePath,
  persist,
}: {
  activity: ActivityRequest;
  stateDirectory: string;
  taskId: string;
  statePath: string;
  persist: (path: string, state: ActivityRunState) => unknown;
}) {
  const warn = activity.warn ?? (() => {});
  const budgetMs = activity.budgetMs ?? SYNC_BUDGET_MS;
  // The explicit source issue is the one supplied, else the one already saved with this run (a resume that names none
  // inherits it). A legacy record with none saved is never inferred from: without one the run skips visibly.
  const savedSource = await savedSourceAssociation(statePath, taskId);
  const source = activity.source ?? savedSource;
  const { requested: requestedTarget, target } = resolveActivityTarget({
    review: activity.review,
    supplied: activity.target,
    saved: await savedTarget(statePath, taskId),
    source: activity.source,
    savedSource,
  });
  let skipReason = target ? activity.skipReason : "missing-association";
  if (!skipReason) {
    const scope = await resolveActivityScope({
      stateDirectory,
      canonicalDirectory: activity.canonicalDirectory,
    });
    if (!scope.managed) skipReason = scope.reason;
  }
  if (!skipReason)
    await assertCanonicalAdmission({
      stateDirectory,
      selectedTaskId: taskId,
      repo: target!.repo,
    });

  let state: AcceptedState;
  let attempt: string | undefined;
  let enabled = false;

  const facts =
    (want: "present" | "absent", requiresEnd: boolean) => async () => {
      let saved: FactsRecord;
      try {
        saved = JSON.parse(await readFile(statePath, "utf8")) as FactsRecord;
      } catch {
        return null;
      }
      if (saved.activity?.attempt !== attempt) return null;
      const labelled = savedActivityTarget(saved);
      if (!labelled) return null;
      // An Explore record has no engine status: it ends when its final-end evidence is saved.
      const ended = recordEnded(saved);
      const running =
        recordKind(saved) === "explore" ? !ended : saved.status === "running";
      // The saved attempt must own the requested running or terminal projection.
      if (requiresEnd ? !ended : !running) return null;
      return {
        target: labelled,
        desired: want,
      };
    };

  const record = async (
    diagnostic: SavedDiagnostic,
    field: "sync" | "attentionSync",
  ) => {
    if (state.activity.attempt !== attempt)
      throw new Error("a later attempt owns this record");
    // A diagnostic that was not saved is never left in memory, where a later save would make it a claim.
    const previous = state.activity[field];
    const adoptsIdentity = builtIdentity && !state.writerIdentity;
    if (adoptsIdentity) state.writerIdentity = builtIdentity;
    state.activity[field] = {
      ...diagnostic,
      ...(diagnostic.detail ? { detail: bounded(diagnostic.detail) } : {}),
      attempt,
    };
    try {
      // `bookkeeping` is the injected persistence for diagnostics: it gets the save and decides whether it runs.
      await (activity.bookkeeping ?? ((_, save) => save()))(diagnostic, () =>
        persist(statePath, state),
      );
    } catch (error) {
      state.activity[field] = previous;
      if (adoptsIdentity) delete state.writerIdentity;
      throw error;
    }
  };

  // The writer identity of a transport built for this run alone (a task-file run has no report writers), saved with
  // the run as the writers' would be. It is only remembered here and saved by `record`, inside the live attempt: a
  // construction that finishes after its budget ended never touches saved state.
  let builtIdentity: WriterIdentity | undefined;
  const createTracker = async ({ signal }: { signal?: AbortSignal } = {}) => {
    // Only an enabled run builds a transport, and an enabled run has a target (none skips as missing-association).
    if (!target) throw new Error("no activity target to build a transport for");
    const { tracker, identity } =
      normalizeCreatedTracker(
        (await activity.createTracker({ target })) as MadeTracker,
      ) ?? {};
    if (identity && !signal?.aborted) builtIdentity = identity;
    return tracker;
  };

  const synchronize = async (
    want: "present" | "absent",
    {
      label = ACTIVITY_LABEL,
      ended = want === "absent",
    }: { label?: string; ended?: boolean } = {},
  ) => {
    const outcome = await synchronizeActivity({
      createTracker,
      loadFacts: facts(want, ended),
      record: (diagnostic) =>
        record(diagnostic, label === ACTIVITY_LABEL ? "sync" : "attentionSync"),
      label,
      budgetMs,
    });
    if (outcome.status === "failed" || outcome.status === "unknown") {
      warn(syncWarning({ label, want, ended, target, outcome }));
    }
    return outcome;
  };

  return {
    /** The target the caller asked for, before any saved one: what a resume checks against the saved record. */
    requestedTarget,
    async accept(loaded: ActivityRunState) {
      state = loaded as AcceptedState;
      const saved = state.sourceAssociation;
      const supplied = source;
      // A changed association was refused before the run was reopened; here only a legacy record can be missing it.
      const reason = skipReason;
      if (state.activity?.attempt) {
        // A resume is a new attempt: earlier end and removal evidence stays history, never current.
        (state.activityHistory ??= []).push(state.activity);
      }
      attempt = randomUUID();
      // Read before this attempt saves anything: the evidence is what earlier runs left.
      const ownsAttention =
        activity.clearOwnAttention === true &&
        !skipReason &&
        target !== undefined &&
        (await updateBranchSetAttention({
          stateDirectory,
          target,
          selectedTaskId: taskId,
        }).catch(() => false));
      if (supplied && !saved) state.sourceAssociation = { ...supplied };
      // A Review with no target saves `null`, so its source association never reads as one.
      if (!state.activityTarget && (target || activity.review))
        state.activityTarget = target ? { ...target } : null;
      state.activity = {
        label: ACTIVITY_LABEL,
        policy: reason ? "skipped" : "enabled",
        ...(reason ? { skipReason: reason } : {}),
        attempt,
        ...(activity.clearAttention || ownsAttention
          ? { managesAttention: true }
          : {}),
        acceptedAt: new Date().toISOString(),
      };
      (state.events ??= []).push({
        type: "activity-attempt-started",
        attempt,
        policy: state.activity.policy,
        ...(reason ? { skipReason: reason } : {}),
        at: new Date().toISOString(),
      });
      if (reason) {
        warn(
          `Activity label ${ACTIVITY_LABEL} skipped (${reason}: ${SKIP_EXPLANATIONS[reason] ?? "not applicable"}); execution and publication proceed normally`,
        );
      }
      try {
        await persist(statePath, state);
      } catch (error) {
        // Without durable acceptance there is no label attempt.
        warn(
          `Activity label ${ACTIVITY_LABEL} not added: acceptance could not be saved (${bounded(error)})`,
        );
        return;
      }
      if (reason) return;
      enabled = true;
      await synchronize("present");
      if (activity.clearAttention)
        await synchronize("absent", { label: ATTENTION_LABEL, ended: false });
    },
    async finalize() {
      if (!enabled) return;
      const removal = await synchronize("absent");
      if (issueNeedsAttention(state))
        await synchronize("present", { label: ATTENTION_LABEL, ended: true });
      else if (
        ["confirmed", "unchanged"].includes(removal.status) &&
        state.activity.managesAttention &&
        !["confirmed", "unchanged"].includes(
          state.activity.attentionSync?.status as string,
        )
      )
        await synchronize("absent", { label: ATTENTION_LABEL, ended: true });
    },
  };
}
